// A table's payment ended because the venue removed Restro at the provider (D213, #1290). Nothing
// can be asked of that account any more: not the money, not that the hold is let go. So the payment
// ends by what Restro already knows, one of two ways: `not_charged` (the money was never asked for,
// or every ask for it is answered: refused, or its hold read as gone or let go since) or
// `outcome_unknown` (an ask has no answer). Each card of a shared payment has an answer of its own.
//
// The rule is decided here, under the payment's locks, whatever the worker read before: the account
// the payment was asked at is recorded and marked removed, or nothing is written. The items go free
// only for `not_charged`, and only once they are back on the guests' table (`lines_back_at`).
//
// A bill closed on the till before its money was taken (D127's earlier order, "Receipt printed"
// included) owes that money, so it is never `not_charged`: it ends here only where an ask never got a
// plain refusal, and a holder of `money.follow_up` is told. Otherwise its own capture ends it.

import { paymentSteps } from '@restro/db'
import { eq } from 'drizzle-orm'
import { z } from 'zod'

import { captureUnanswered } from '../capture-answers'
import { idSchema } from '../ids'
import { ACCESS_REMOVED_REASON, accountRemoved, raiseOutcomeUnknown } from './account-removed'
import {
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_OUTCOME_UNKNOWN_KIND,
  PAYMENT_STRANDED_KIND,
} from './alert-rules'
import { answersIn, type StepAnswer } from './capture-state'
import { defineCommand, type ServiceTx } from './definition'
import {
  endShareBeforeClose,
  type HoldRow,
  holdsOf,
  logHold,
  neverMade,
  refundTakenCards,
  SHARE_SHORT,
  setHold,
} from './group-payment'
import {
  billClosedUntaken,
  chargedAfterLetGo,
  closeAttempted,
  closePaymentAlert,
  endPayFirstBeforePos,
  enterAttempted,
  isFinalHold,
  isFinalPaymentState,
  type PAYMENT_STEP_NAMES,
  type PaymentRow,
} from './pay'
import { at, type Locked, lockRoute, move, raise, refusedLock, UNDONE_REASONS } from './pay-route'
import { logNotEnded, type NotEndedCode } from './payment-trace'
import type { ServiceResult } from './results'
import { removalOf } from './stop-cause'
import { mayHaveMoved } from './whole-bill-route'

/**
 * The same, where a pay-first order was already on the till: the order stands, and the waiter takes
 * the payment. The guest's own line reads this (`packages/shell/src/paying.ts`).
 */
export const ACCESS_REMOVED_ON_TILL_REASON = 'access_removed_on_till'

/** The states in which a payment's items stand on its payment table, or may. */
const AWAY_STATES: readonly string[] = ['isolated', 'entered', 'checked']

interface Card {
  readonly hold: HoldRow
  /** This card was asked for, and nothing says whether it was charged (`unansweredIn`). */
  readonly unanswered: boolean
}

/** What is known of the payment's money, read under its lock. */
interface Known {
  readonly cards: readonly Card[]
  /** One of a group payment's cards was charged for the bill; one let go before is given back alone. */
  readonly taken: boolean
  /** The same of the payment's one card, or of any card of a shared one. */
  readonly unanswered: boolean
  /** A move to the payment table was sent that the POS did not plainly refuse. */
  readonly mayHaveMoved: boolean
  /** Every ask went to the account the payment records. */
  readonly recorded: boolean
}

/** Whether a recorded step is `name`, a name that `payment.step` takes. */
const isStep = (row: { readonly step: string }, name: (typeof PAYMENT_STEP_NAMES)[number]) =>
  row.step === name

/**
 * The cards (null: a payment's one card) that were asked for with no answer. A hold read as gone, or
 * let go since, is an answer: nothing was taken from it, and nothing can be (`answersIn`).
 */
function unansweredIn(
  payment: PaymentRow,
  steps: readonly (StepAnswer & { readonly step: string })[],
  holds: readonly HoldRow[],
): ReadonlySet<string | null> {
  const captures = steps.filter((row) => isStep(row, 'capture'))
  const releases = steps.filter((row) => isStep(row, 'release'))
  if (!billClosedUntaken(payment)) return answersIn({ captures, releases, holds }).unanswered
  // A bill closed already has no road for a card known not to be charged: its money is owed, and
  // its own capture would be asked for ever at an account that answers no more. So an ask with no
  // answer ends it here as not known, even where its hold was let go since.
  const ids = [null, ...holds.filter((hold) => hold.state !== 'captured').map((hold) => hold.id)]
  return new Set(ids.filter((id) => captureUnanswered(captures.filter((row) => row.holdId === id))))
}

async function known(stx: ServiceTx, payment: PaymentRow): Promise<Known> {
  const steps = await stx.tx
    .select({
      holdId: paymentSteps.holdId,
      step: paymentSteps.step,
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
    })
    .from(paymentSteps)
    .where(eq(paymentSteps.paymentId, payment.id))
  const holds = payment.sharedMinor === null ? [] : await holdsOf(stx, payment.id)
  const unanswered = unansweredIn(payment, steps, holds)
  const asked = new Set(steps.filter((row) => isStep(row, 'createHold')).map((row) => row.holdId))
  return {
    cards: holds.map((hold) => ({ hold, unanswered: unanswered.has(hold.id) })),
    taken: holds.some((hold) => hold.state === 'captured' && !chargedAfterLetGo(hold)),
    unanswered: unanswered.size > 0,
    mayHaveMoved: (await mayHaveMoved(stx, [payment.id])).has(payment.id),
    recorded: holds.every(
      (hold) => !asked.has(hold.id) || hold.providerAccountRef === payment.providerAccountRef,
    ),
  }
}

/** True where the items are on the guests' table, or free on the guests' order, for certain. */
async function linesBack(stx: ServiceTx, payment: PaymentRow, facts: Known): Promise<boolean> {
  if (payment.kind === 'pay_first') {
    // `not_on_till` is a manager's answer: the order is not on the till after all.
    return payment.reason === 'not_on_till' || !(await enterAttempted(stx, payment.id))
  }
  if (!facts.mayHaveMoved) return true
  // `cancelling` follows a move that took nothing (the POS said no to every one sent, or the items
  // were read on the guests' tables), or one undone; any other says `stranded` (#1429). An undo is
  // proven only when every item of the payment is back (#1442).
  return payment.state === 'cancelling' && payment.reason !== 'stranded'
}

/** Every card not ended yet gets its own ending, in the payment's transaction. */
async function endCards(stx: ServiceTx, payment: PaymentRow, facts: Known): Promise<void> {
  for (const { hold, unanswered } of facts.cards) {
    if (isFinalHold(hold.state)) continue
    // A card never asked for holds nothing anywhere: it ends as one always did.
    const made = !(await neverMade(stx, hold.id))
    const state = !made ? 'released' : unanswered ? 'outcome_unknown' : 'not_charged'
    await setHold(stx, hold, state, { reason: ACCESS_REMOVED_REASON })
    await logHold(stx, payment, hold, state, ACCESS_REMOVED_REASON)
  }
}

/**
 * Ends a payment whose bill was closed before its money was taken, one ask for it with no definite
 * answer. A card charged keeps its money: its bill is closed.
 */
async function endClosedBill(stx: ServiceTx, locked: Locked, facts: Known): Promise<void> {
  const { payment } = locked
  await endCards(stx, payment, facts)
  const taken = facts.cards.reduce(
    (sum, { hold }) =>
      sum + (hold.state === 'captured' && !chargedAfterLetGo(hold) ? (hold.capturedMinor ?? 0) : 0),
    0,
  )
  await move(stx, locked, 'outcome_unknown', {
    reason: ACCESS_REMOVED_REASON,
    formValues: null,
    ...(facts.taken ? { capturedMinor: taken } : {}),
  })
  if (!locked.alerts.has(PAYMENT_OUTCOME_UNKNOWN_KIND)) await raiseOutcomeUnknown(stx, payment)
  await raise(stx, locked, PAYMENT_CAPTURE_FAILED_KIND, 'money.follow_up', {
    outcome: 'unknown',
    providerKind: payment.providerKind,
  })
}

/**
 * Staff's alert for items left on the payment table. After `outcome_unknown` its words say that the
 * card may have been charged, so one raised before, which says only to move them back, is replaced.
 */
async function raiseLeft(stx: ServiceTx, locked: Locked, unknown: boolean): Promise<void> {
  if (!unknown) return raise(stx, locked, PAYMENT_STRANDED_KIND, 'alerts.answer')
  const earlier = locked.alerts.get(PAYMENT_STRANDED_KIND)
  if (earlier !== undefined && earlier.doneAt === null) await closePaymentAlert(stx, earlier.id)
  const others = new Map([...locked.alerts].filter(([kind]) => kind !== PAYMENT_STRANDED_KIND))
  await raise(stx, { ...locked, alerts: others }, PAYMENT_STRANDED_KIND, 'alerts.answer', {
    outcome: 'unknown',
  })
}

/** Accepted, with nothing changed on the payment but the entry that says why it is not ended. */
async function notEnded(
  stx: ServiceTx,
  payment: Locked['payment'],
  code: NotEndedCode,
): Promise<ServiceResult> {
  await logNotEnded(stx, payment, code, await removalOf(stx, payment))
  return at(payment, payment.state, false, { notEnded: code })
}

/**
 * `payment.account_gone` (D213, #1290): the payment's account is one the venue removed Restro from,
 * so the payment ends, each of its cards with it. Where its items stand on a payment table and
 * nothing was charged, they go back first: the payment takes the road of a failed check, and ends on
 * the next run, once the move back is proven or given up. A bill closed on the till already ends only
 * where an ask for its money never got a plain refusal (`endClosedBill`).
 *
 * Not ended, with the payment left as it is: no account recorded (a payment from before it was), the
 * account not marked removed, money taken (its bill closes), a bill closed whose every ask was refused
 * or never made (its capture ends it), or a move to the payment table still under way
 * (`lines_moving`). A refusal would leave no trace, so the command is accepted, changes nothing on the
 * payment, answers why (`notEnded`), and keeps it on the payment (`logNotEnded`).
 *
 * A shared payment already undone, its charged cards given back and no card left to ask of, is left
 * for `payment.settle` to end, and nothing is written about it.
 */
export function paymentAccountGone() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.account_gone'),
      paymentId: idSchema('py'),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [
          PAYMENT_CAPTURE_FAILED_KIND,
          PAYMENT_CHECK_FAILED_KIND,
          PAYMENT_OUTCOME_UNKNOWN_KIND,
          PAYMENT_STRANDED_KIND,
        ],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const closed = billClosedUntaken(payment)
      if (isFinalPaymentState(payment.state) && !closed) return at(payment, payment.state, false)
      if (payment.providerAccountRef === null) return notEnded(stx, payment, 'account_unrecorded')
      if (payment.capturedMinor !== null) return notEnded(stx, payment, 'payment_captured')
      const facts = await known(stx, payment)
      if (!facts.recorded) return notEnded(stx, payment, 'account_unrecorded')
      const account = {
        providerKind: payment.providerKind,
        accountRef: payment.providerAccountRef,
      }
      if (!(await accountRemoved(stx, account)))
        return notEnded(stx, payment, 'account_not_removed')

      const undoing = payment.state === 'isolated' && UNDONE_REASONS.includes(payment.reason ?? '')
      const away = AWAY_STATES.includes(payment.state)
      // A bill closed, or that may be, before its money was taken (D127's earlier order).
      if (closed) {
        if (!facts.unanswered) return notEnded(stx, payment, 'close_attempted')
        await endClosedBill(stx, locked, facts)
        return at(payment, 'outcome_unknown', true)
      }
      if (away && (await closeAttempted(stx, payment.id))) {
        return notEnded(stx, payment, 'close_attempted')
      }
      // Nothing is left to ask of a card, and one was charged: the bill closes as it always does. A
      // shared payment already undone is past its bill and its refunds: `payment.settle` ends it next.
      const left = facts.cards.some(({ hold }) => !isFinalHold(hold.state))
      if (facts.taken && !left && !facts.unanswered && !undoing && payment.reason !== SHARE_SHORT) {
        if (payment.state === 'cancelling') return at(payment, payment.state, false)
        return notEnded(stx, payment, 'payment_captured')
      }
      const back = await linesBack(stx, payment, facts)
      if (!back && !away && payment.state !== 'cancelling')
        return notEnded(stx, payment, 'lines_moving')

      if (!back && away && payment.kind === 'on_bill' && !facts.taken && !facts.unanswered) {
        if (undoing) return at(payment, payment.state, false)
        // The last check can't pass with no hold behind it: the items go back as after any failed one.
        if (payment.sharedMinor === null) {
          const details = { cause: ACCESS_REMOVED_REASON }
          await move(stx, locked, 'isolated', { reason: 'check_failed' }, details)
        } else {
          await endShareBeforeClose(stx, locked, 'check_failed', { why: ACCESS_REMOVED_REASON })
        }
        await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer', {
          reason: ACCESS_REMOVED_REASON,
        })
        return at(payment, 'isolated', true)
      }

      await endCards(stx, payment, facts)
      // A card charged while the others were not is owed back in full (D202). The refund can't be
      // sent any more, so it fails and stands on Tonight for a manager to follow.
      if (facts.taken) {
        await refundTakenCards(
          stx,
          payment,
          facts.cards.map(({ hold }) => hold),
        )
      }
      const state = facts.unanswered ? 'outcome_unknown' : 'not_charged'
      const free = back && state === 'not_charged' && !facts.taken
      const onTill = payment.kind === 'pay_first' && !back
      await move(stx, locked, state, {
        reason: onTill ? ACCESS_REMOVED_ON_TILL_REASON : ACCESS_REMOVED_REASON,
        formValues: null,
        ...(free ? { linesBackAt: await stx.dbNow() } : {}),
      })
      if (payment.kind === 'pay_first' && back) {
        await endPayFirstBeforePos(stx, payment, ACCESS_REMOVED_REASON)
      }
      if (state === 'outcome_unknown') {
        // It says that the card was not charged, which nobody knows now.
        const checkFailed = locked.alerts.get(PAYMENT_CHECK_FAILED_KIND)
        if (checkFailed !== undefined && checkFailed.doneAt === null) {
          await closePaymentAlert(stx, checkFailed.id)
        }
        if (!locked.alerts.has(PAYMENT_OUTCOME_UNKNOWN_KIND)) {
          await raiseOutcomeUnknown(stx, payment)
        }
      }
      if (!back && payment.paymentTableId !== null) {
        await raiseLeft(stx, locked, state === 'outcome_unknown')
      }
      return at(payment, state, true)
    },
  })
}

export const ACCOUNT_GONE_COMMANDS = {
  'payment.account_gone': paymentAccountGone(),
} as const
