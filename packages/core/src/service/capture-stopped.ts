// "Restro will never charge this payment" (#1290): one row in the payment's own steps, `stopCapture`
// (`CAPTURE_STOPPED_STEP`), never taken back. For a group payment it is one fact for every card.
//
// The row and a capture's `attempting` row are both written under the payment's row lock, and the
// attempt is refused once the row stands (`payment.step`: `capture_stopped`). So whichever comes
// first wins: money that may have been asked for is never called uncharged, and money called
// uncharged is never asked for. The row's answer is why Restro stopped (`StoppedReason`).
//
// Two commands: `payment.stop_capture` records it, and `payment.end_stopped` ends such a payment,
// by the roads that already let a hold go.

import { paymentSteps, payments } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { isAccountRefusal } from '../account-refusals'
import { captureUnanswered } from '../capture-answers'
import { idSchema } from '../ids'
import { subtractMinor, sumSignedMinor } from '../money'
import {
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_UNCONFIRMED_KIND,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { endShareBeforeClose, holdsOf, letGo } from './group-payment'
import { AMOUNT_BEFORE_DETAIL, TIP_BEFORE_DETAIL } from './log'
import {
  CAPTURE_STOPPED_STEP,
  captureStopped,
  closeAttempted,
  enterAttempted,
  isFinalPaymentState,
  type PAYMENT_STEP_NAMES,
  type PaymentRow,
} from './pay'
import {
  ACCESS_REFUSED_REASON,
  at,
  type Locked,
  lockRoute,
  move,
  PAID_NOT_CLOSED,
  raise,
  raiseInstead,
  refusedLock,
  UNDONE_REASONS,
} from './pay-route'
import { refused } from './results'

/**
 * Why Restro will never charge a payment: the provider refuses Restro's access, or paying is paused.
 * Either way its guest is told that paying is paused.
 */
const PAUSED_REASON = 'paying_paused'
const STOPPED_REASONS = [ACCESS_REFUSED_REASON, PAUSED_REASON] as const
type StoppedReason = (typeof STOPPED_REASONS)[number]

/** The outcomes of the payment's steps called `name`, oldest first, by card (null: its own). */
async function stepsNamed(
  stx: ServiceTx,
  id: string,
  name: (typeof PAYMENT_STEP_NAMES)[number] | typeof CAPTURE_STOPPED_STEP,
): Promise<{ holdId: string | null; outcome: string; answer: string | null }[]> {
  return await stx.tx
    .select({
      holdId: paymentSteps.holdId,
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
    })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, name)))
    .orderBy(paymentSteps.seq)
}

/** Why Restro stopped, as the record says it: every ending says the same, whoever carries it out. */
async function stoppedReason(stx: ServiceTx, id: string): Promise<StoppedReason> {
  const [record] = await stepsNamed(stx, id, CAPTURE_STOPPED_STEP)
  return STOPPED_REASONS.find((reason) => reason === record?.answer) ?? PAUSED_REASON
}

/**
 * True while a capture of the payment, or of a card of it, has no answer. A card is answered once it
 * is charged, once its hold is let go, or once a read showed that hold gone (the worker's `gone`
 * row): nothing can be taken from it any more. A read that shows the money still held is no answer:
 * the capture can still land late (`captureUnanswered`).
 */
async function anyCaptureUnanswered(
  stx: ServiceTx,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<boolean> {
  const captures = await stepsNamed(stx, payment.id, 'capture')
  const over = new Set<string | null>(
    captures
      .filter((row) => row.outcome === 'unknown' && row.answer === 'gone')
      .map((row) => row.holdId),
  )
  if (payment.sharedMinor !== null) {
    for (const hold of await holdsOf(stx, payment.id)) {
      if (hold.state === 'captured' || hold.state === 'released') over.add(hold.id)
    }
  }
  const asked = new Set(captures.map((row) => row.holdId))
  return [...asked].some(
    (holdId) =>
      !over.has(holdId) && captureUnanswered(captures.filter((row) => row.holdId === holdId)),
  )
}

/** True where the provider refused a capture of the payment because it refuses Restro's access. */
async function accessRefused(stx: ServiceTx, id: string): Promise<boolean> {
  const captures = await stepsNamed(stx, id, 'capture')
  return captures.some((row) => row.outcome === 'refused' && isAccountRefusal(row.answer))
}

/**
 * `payment.stop_capture`: Restro will never charge the payment, and why. Said again, it changes
 * nothing: the first reason stays.
 *
 * Refused where that is not so, or can't be known:
 * - `payment_mismatch`: a booking's prepayment, which waits for paying to work again (D214);
 * - `payment_captured`: the whole payment was charged. A group payment with some cards charged is
 *   taken: the record is about the others;
 * - `close_attempted`: the bill is closed on the POS, or may be, before its money was taken (D127's
 *   earlier order), so its money is still to be taken;
 * - `payment_final`: the payment is over. One that waits for a manager's answer about its entry
 *   (`enter_unknown`, `entered_check_failed`) is not: that answer may still lead to a charge;
 * - `capture_unanswered`: a capture has no definite answer, so a guest may have been charged;
 * - `payment_mismatch` too, for `access_refused` where no capture was refused for access.
 */
function paymentStopCapture() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.stop_capture'),
      paymentId: idSchema('py'),
      reason: z.enum(STOPPED_REASONS),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      // Not `lockRoute`: a song request's payment has no table to lock.
      const [payment] = await stx.tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, command.paymentId), eq(payments.venueId, stx.venueId)))
        .for('update')
      if (payment === undefined) return refused(null, 'payment_missing')
      if (await captureStopped(stx, payment.id)) return at(payment, payment.state, false)
      if (payment.kind === 'prepayment') {
        return refused(null, 'payment_mismatch', { reason: 'kind' })
      }
      if (payment.capturedMinor !== null) return refused(null, 'payment_captured')
      const waiting = payment.state === 'unconfirmed'
      if (isFinalPaymentState(payment.state) && !waiting) {
        return refused(null, 'payment_final', { state: payment.state })
      }
      const closed = payment.state === 'closed' || payment.reason === 'receipt_printed'
      if (closed || (await closeAttempted(stx, payment.id))) {
        return refused(null, 'close_attempted')
      }
      if (await anyCaptureUnanswered(stx, payment)) return refused(null, 'capture_unanswered')
      if (command.reason === ACCESS_REFUSED_REASON && !(await accessRefused(stx, payment.id))) {
        return refused(null, 'payment_mismatch', { reason: 'stop_reason' })
      }
      await stx.tx.insert(paymentSteps).values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        step: CAPTURE_STOPPED_STEP,
        outcome: 'done',
        answer: command.reason,
        ...stx.provenance,
      })
      return at(payment, payment.state, true)
    },
  })
}

/** True where nothing of the payment ever moved on the POS: its items are where they were. */
async function untouchedOnPos(stx: ServiceTx, payment: PaymentRow): Promise<boolean> {
  return payment.kind === 'pay_first'
    ? !(await enterAttempted(stx, payment.id))
    : (await stepsNamed(stx, payment.id, 'isolateLines')).length === 0
}

/**
 * A group payment with a card charged (D214 number 3): the charged money stays taken and is never
 * given back by itself, so the bill can't be closed by Restro and is a manager's, "Paid by card, not
 * closed on the till". The other holds are let go, and no new card is asked for.
 *
 * The payment's amount and tip become the charged cards' own, as a covered share's are its paying
 * cards' (`coverIfHeld`): what was let go was never paid, so no screen may say it was.
 * `sharedMinor` stays: the shared amount less the charged cards' parts is still to collect, and the
 * alert carries it. The Log's line keeps the amounts as they were, for the payment's lines before it.
 */
async function endPartlyCharged(
  stx: ServiceTx,
  locked: Locked,
  capturedMinor: number,
  why: StoppedReason,
): Promise<'unconfirmed'> {
  const holds = await holdsOf(stx, locked.payment.id)
  for (const hold of holds) await letGo(stx, locked.payment, hold, why)
  const charged = holds.filter((hold) => hold.state === 'captured')
  const tips = sumSignedMinor(charged.map((hold) => hold.tipMinor))
  const paid = { amountMinor: capturedMinor, tipMinor: Math.min(tips, capturedMinor) }
  const own = { ...locked, payment: { ...locked.payment, ...paid } }
  const details = {
    code: 'capture_stopped',
    why,
    [AMOUNT_BEFORE_DETAIL]: locked.payment.amountMinor,
    [TIP_BEFORE_DETAIL]: locked.payment.tipMinor,
  }
  const set = { reason: 'close_refused', capturedMinor, ...paid }
  await move(stx, own, 'unconfirmed', set, details)
  const parts = subtractMinor(paid.amountMinor, paid.tipMinor)
  const shared = locked.payment.sharedMinor ?? parts
  // Never the words or the amounts of a question left open from before.
  await raiseInstead(stx, own, PAYMENT_UNCONFIRMED_KIND, 'money.follow_up', {
    question: PAID_NOT_CLOSED,
    toCollectMinor: shared > parts ? subtractMinor(shared, parts) : 0,
  })
  return 'unconfirmed'
}

/**
 * `payment.end_stopped`: a table's payment that Restro will never charge ends on the road that lets
 * its hold go. The provider's release, or the move back of the items, is the worker's next step.
 *
 * - Nothing moved on the POS yet: `cancelling`, and the holds are released.
 * - A bill's items on the payment table: they go back first, as after a failed last check
 *   (`isolated`, `paying_paused`, or `access_refused` where the provider refused Restro's access),
 *   and then the holds are released.
 * - A pay-first order on the till: the order stands and staff take the payment there, so the hold is
 *   released (`no_receipt`) and staff are told the items stand on the payment table. Never
 *   `payment.captured`'s refusal, which ends `capture_failed` and leaves the hold standing.
 * - A group payment with a card charged: `endPartlyCharged`.
 *
 * It changes nothing while the items may be on their way to the payment table, or on their way back.
 */
function paymentEndStopped() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.end_stopped'), paymentId: idSchema('py') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_CHECK_FAILED_KIND, PAYMENT_STRANDED_KIND, PAYMENT_UNCONFIRMED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (!(await captureStopped(stx, payment.id))) return refused(null, 'capture_not_stopped')
      const group = payment.sharedMinor !== null
      const why = await stoppedReason(stx, payment.id)
      // Staff's alert says why, and only now, with the record written: the card was not charged.
      const refusedAccess = why === ACCESS_REFUSED_REASON
      // The provider as it was then, which the alert and the Log's line name.
      const provider: Record<string, string> = refusedAccess
        ? { providerKind: payment.providerKind }
        : {}
      const said: Record<string, string> = refusedAccess ? { reason: why, ...provider } : {}
      const logged = { cause: why, ...provider }

      if (['awaiting_guest', 'held', 'queued'].includes(payment.state)) {
        if (!(await untouchedOnPos(stx, payment))) return at(payment, payment.state, false)
        if (group) {
          const holds = await holdsOf(stx, payment.id)
          for (const hold of holds) await letGo(stx, payment, hold, why)
        }
        await move(stx, locked, 'cancelling', { reason: why, formValues: null }, logged)
        return at(payment, 'cancelling', true)
      }

      const undoing = payment.state === 'isolated' && UNDONE_REASONS.includes(payment.reason ?? '')
      const away = ['isolated', 'entered', 'checked'].includes(payment.state)
      if (!away || undoing || payment.capturedMinor !== null) {
        return at(payment, payment.state, false)
      }

      if (payment.kind === 'pay_first') {
        await move(stx, locked, 'cancelling', { reason: 'no_receipt' }, logged)
        if (payment.paymentTableId !== null) {
          await raise(stx, locked, PAYMENT_STRANDED_KIND, 'alerts.answer', said)
        }
        return at(payment, 'cancelling', true)
      }

      if (group) {
        const holds = await holdsOf(stx, payment.id)
        const capturedMinor = sumSignedMinor(holds.map((hold) => hold.capturedMinor ?? 0))
        if (capturedMinor > 0) {
          return at(payment, await endPartlyCharged(stx, locked, capturedMinor, why), true)
        }
        await endShareBeforeClose(stx, locked, why, provider)
      } else {
        await move(stx, locked, 'isolated', { reason: why }, logged)
      }
      await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer', said)
      return at(payment, 'isolated', true)
    },
  })
}

/** Commands about a payment that is never charged (#1290), registered in `./commands.ts`. */
export const CAPTURE_STOPPED_COMMANDS = {
  'payment.stop_capture': paymentStopCapture(),
  'payment.end_stopped': paymentEndStopped(),
} as const
