/**
 * The provider's answer that comes after a payment has ended (#1290, D213). The payment stays as it
 * ended; the Log says what the provider answered, once per payment and answer however often it is
 * read again. Money taken is the last word: nothing says "not charged" after it.
 */
import { logEntries, paymentHolds, payments } from '@restro/db'
import { and, eq, gt } from 'drizzle-orm'

import { captureAnswers, isFinalPaymentState } from './capture-state'
import type { ServiceTx } from './definition'

export const LATE_ANSWER_KIND = 'payment.late_answer'

/** One step's outcome as `payment.step` records it, once its row is written. */
interface StepOutcome {
  readonly step: string
  readonly outcome: string
  readonly answer: string | null
}

/** What a recorded step says about the guest's money, or null where it says nothing for certain. */
function moneyOf(step: StepOutcome): 'charged' | 'not_charged' | null {
  if (step.step !== 'capture' && step.step !== 'release') return null
  if (step.answer === 'already_captured') return 'charged'
  if (step.step === 'capture' && step.answer === 'landed') return 'charged'
  if (step.outcome === 'done') return step.step === 'capture' ? 'charged' : 'not_charged'
  if (step.step === 'capture') {
    const noMoney = step.outcome === 'refused' || step.answer === 'gone'
    return noMoney ? 'not_charged' : null
  }
  return step.outcome === 'unknown' && step.answer === 'landed' ? 'not_charged' : null
}

/** After a step is recorded: whether it answered a payment that had already ended. */
export async function logLateStep(stx: ServiceTx, id: string, step: StepOutcome): Promise<void> {
  const money = moneyOf(step)
  if (money !== null) await logLateAnswer(stx, id, money)
}

/**
 * Keeps the provider's answer in the Log where the payment had ended with no money taken. "Not
 * charged" is news only where it was not known, and only once every card of it is answered.
 */
export async function logLateAnswer(
  stx: ServiceTx,
  id: string,
  answer: 'charged' | 'not_charged',
): Promise<void> {
  // Locked, so two readings at once write one entry.
  const [payment] = await stx.tx
    .select()
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.venueId, stx.venueId)))
    .for('update')
  if (payment === undefined || !isFinalPaymentState(payment.state)) return
  if (payment.capturedMinor !== null) return
  if (answer === 'not_charged') {
    if (payment.state !== 'outcome_unknown') return
    if ((await captureAnswers(stx, payment)).unanswered.size > 0) return
    if (await cardTaken(stx, id)) return
  }
  const said = await stx.tx
    .select({ answer: logEntries.toState })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.paymentId, id),
        eq(logEntries.kind, LATE_ANSWER_KIND),
      ),
    )
  if (said.some((entry) => entry.answer === answer || entry.answer === 'charged')) return
  await stx.log({
    kind: LATE_ANSWER_KIND,
    paymentId: id,
    ...(payment.tableId === null ? {} : { tableId: payment.tableId }),
    ...(payment.sittingId === null ? {} : { sittingId: payment.sittingId }),
    ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
    ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
    toState: answer,
    details: { providerKind: payment.providerKind },
  })
}

/** Whether a card of a group payment is known to have been charged. */
async function cardTaken(stx: ServiceTx, id: string): Promise<boolean> {
  const [taken] = await stx.tx
    .select({ id: paymentHolds.id })
    .from(paymentHolds)
    .where(and(eq(paymentHolds.paymentId, id), gt(paymentHolds.capturedMinor, 0)))
    .limit(1)
  return taken !== undefined
}
