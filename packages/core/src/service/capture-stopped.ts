// "Restro will never charge this payment" (#1290): one row in the payment's own steps, `stopCapture`
// (`CAPTURE_STOPPED_STEP`), never taken back. For a group payment it is one fact for every card.
//
// The row and a capture's `attempting` row are both written under the payment's row lock, and the
// attempt is refused once the row stands (`payment.step`: `capture_stopped`). So whichever comes
// first wins: money that may have been asked for is never called uncharged, and money called
// uncharged is never asked for.
//
// Two commands: `payment.stop_capture` records it, and `payment.end_stopped` ends such a payment,
// by the roads that already let a hold go.

import { paymentSteps, payments } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { captureUnanswered } from '../capture-answers'
import { idSchema } from '../ids'
import { sumSignedMinor } from '../money'
import {
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_UNCONFIRMED_KIND,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { endShareBeforeClose, holdsOf, letGo } from './group-payment'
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
  at,
  type Locked,
  lockRoute,
  move,
  PAID_NOT_CLOSED,
  raise,
  refusedLock,
  UNDONE_REASONS,
} from './pay-route'
import { refused } from './results'

/** Why a payment Restro will never charge ends: its guest is told that paying is paused. */
const STOPPED_REASON = 'paying_paused'

/** The outcomes of the payment's steps called `name`, oldest first, by card (null: its own). */
async function stepsNamed(
  stx: ServiceTx,
  id: string,
  name: (typeof PAYMENT_STEP_NAMES)[number],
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

/** True while a capture of the payment, or of a card of it not charged yet, has no answer. */
async function anyCaptureUnanswered(
  stx: ServiceTx,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<boolean> {
  const captures = await stepsNamed(stx, payment.id, 'capture')
  const charged = new Set(
    payment.sharedMinor === null
      ? []
      : (await holdsOf(stx, payment.id))
          .filter((hold) => hold.state === 'captured')
          .map((hold) => hold.id),
  )
  const asked = new Set(captures.map((row) => row.holdId))
  return [...asked].some(
    (holdId) =>
      (holdId === null || !charged.has(holdId)) &&
      captureUnanswered(captures.filter((row) => row.holdId === holdId)),
  )
}

/**
 * `payment.stop_capture`: Restro will never charge the payment. Said again, it changes nothing.
 *
 * Refused where that is not so, or can't be known:
 * - `payment_mismatch`: a booking's prepayment, which waits for paying to work again (D214);
 * - `payment_captured`: the whole payment was charged. A group payment with some cards charged is
 *   taken: the record is about the others;
 * - `close_attempted`: the bill is closed on the POS, or may be, before its money was taken (D127's
 *   earlier order), so its money is still to be taken;
 * - `payment_final`: the payment is over. One that waits for a manager's answer about its entry
 *   (`enter_unknown`, `entered_check_failed`) is not: that answer may still lead to a charge;
 * - `capture_unanswered`: a capture has no definite answer, so a guest may have been charged.
 */
function paymentStopCapture() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.stop_capture'), paymentId: idSchema('py') }),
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
      await stx.tx.insert(paymentSteps).values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        step: CAPTURE_STOPPED_STEP,
        outcome: 'done',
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
 * `sharedMinor` stays: with it, what is still to collect is known.
 */
async function endPartlyCharged(
  stx: ServiceTx,
  locked: Locked,
  capturedMinor: number,
): Promise<'unconfirmed'> {
  const holds = await holdsOf(stx, locked.payment.id)
  for (const hold of holds) await letGo(stx, locked.payment, hold, STOPPED_REASON)
  const charged = holds.filter((hold) => hold.state === 'captured')
  const tips = sumSignedMinor(charged.map((hold) => hold.tipMinor))
  const paid = { amountMinor: capturedMinor, tipMinor: Math.min(tips, capturedMinor) }
  const own = { ...locked, payment: { ...locked.payment, ...paid } }
  const details = { code: 'capture_stopped' }
  const set = { reason: 'close_refused', capturedMinor, ...paid }
  await move(stx, own, 'unconfirmed', set, details)
  const question = { question: PAID_NOT_CLOSED }
  await raise(stx, own, PAYMENT_UNCONFIRMED_KIND, 'money.follow_up', question, true)
  return 'unconfirmed'
}

/**
 * `payment.end_stopped`: a table's payment that Restro will never charge ends on the road that lets
 * its hold go. The provider's release, or the move back of the items, is the worker's next step.
 *
 * - Nothing moved on the POS yet: `cancelling`, and the holds are released.
 * - A bill's items on the payment table: they go back first, as after a failed last check
 *   (`isolated`, `paying_paused`), and then the holds are released.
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

      if (['awaiting_guest', 'held', 'queued'].includes(payment.state)) {
        if (!(await untouchedOnPos(stx, payment))) return at(payment, payment.state, false)
        if (group) {
          const holds = await holdsOf(stx, payment.id)
          for (const hold of holds) await letGo(stx, payment, hold, STOPPED_REASON)
        }
        await move(stx, locked, 'cancelling', { reason: STOPPED_REASON, formValues: null })
        return at(payment, 'cancelling', true)
      }

      const undoing = payment.state === 'isolated' && UNDONE_REASONS.includes(payment.reason ?? '')
      const away = ['isolated', 'entered', 'checked'].includes(payment.state)
      if (!away || undoing || payment.capturedMinor !== null) {
        return at(payment, payment.state, false)
      }

      if (payment.kind === 'pay_first') {
        await move(stx, locked, 'cancelling', { reason: 'no_receipt' }, { cause: STOPPED_REASON })
        if (payment.paymentTableId !== null) {
          await raise(stx, locked, PAYMENT_STRANDED_KIND, 'alerts.answer')
        }
        return at(payment, 'cancelling', true)
      }

      if (group) {
        const holds = await holdsOf(stx, payment.id)
        const capturedMinor = sumSignedMinor(holds.map((hold) => hold.capturedMinor ?? 0))
        if (capturedMinor > 0) {
          return at(payment, await endPartlyCharged(stx, locked, capturedMinor), true)
        }
        await endShareBeforeClose(stx, locked, STOPPED_REASON)
      } else {
        await move(stx, locked, 'isolated', { reason: STOPPED_REASON })
      }
      await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer')
      return at(payment, 'isolated', true)
    },
  })
}

/** Commands about a payment that is never charged (#1290), registered in `./commands.ts`. */
export const CAPTURE_STOPPED_COMMANDS = {
  'payment.stop_capture': paymentStopCapture(),
  'payment.end_stopped': paymentEndStopped(),
} as const
