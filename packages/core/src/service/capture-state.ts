// What the payment's own steps say about its captures (`payment_steps`, append-only): whether one has
// no answer yet, and whether the provider refuses Restro's access (#1290). Core judges by these rows
// and never by the worker's word, so nothing reads as not charged, and no guest is asked for another
// card, while the rows say otherwise.

import { paymentHolds, paymentSteps } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { isAccountRefusal } from '../account-refusals'
import { captureUnanswered } from '../capture-answers'
import type { ServiceTx } from './definition'
import type { CAPTURE_STOPPED_STEP, PAYMENT_STEP_NAMES, PaymentRow } from './pay'

/** The outcomes of the payment's steps called `name`, oldest first, by card (null: its own). */
export async function stepsNamed(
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

/**
 * The cards of the payment (null: the one card of a payment that is not shared) with a capture that
 * has no answer (`unanswered`), and those whose hold the provider let go (`released`: a release it
 * confirmed, or one a read showed landed). A card is answered once it is charged, once its hold is
 * let go (its own state, or `released`), or once a read showed that hold gone (the worker's `gone`
 * row): nothing can be taken from it any more. A read that shows the money still held is no answer:
 * the capture can still land late (`captureUnanswered`).
 */
export async function captureAnswers(
  stx: ServiceTx,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<{
  readonly unanswered: ReadonlySet<string | null>
  readonly released: ReadonlySet<string | null>
}> {
  const captures = await stepsNamed(stx, payment.id, 'capture')
  const released = new Set<string | null>()
  for (const row of await stepsNamed(stx, payment.id, 'release')) {
    const landed = row.outcome === 'unknown' && row.answer === 'landed'
    if (row.outcome === 'done' || landed) released.add(row.holdId)
  }
  const over = new Set(released)
  for (const row of captures) {
    if (row.outcome === 'unknown' && row.answer === 'gone') over.add(row.holdId)
  }
  if (payment.sharedMinor !== null) {
    const holds = await stx.tx
      .select({ id: paymentHolds.id, state: paymentHolds.state })
      .from(paymentHolds)
      .where(eq(paymentHolds.paymentId, payment.id))
    for (const hold of holds) {
      if (hold.state === 'captured' || hold.state === 'released') over.add(hold.id)
    }
  }
  const asked = [...new Set(captures.map((row) => row.holdId))]
  const unanswered = asked.filter(
    (holdId) =>
      !over.has(holdId) && captureUnanswered(captures.filter((row) => row.holdId === holdId)),
  )
  return { unanswered: new Set(unanswered), released }
}

/** True while a capture of the payment, or of a card of it, has no answer (`captureAnswers`). */
export async function anyCaptureUnanswered(
  stx: ServiceTx,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<boolean> {
  return (await captureAnswers(stx, payment)).unanswered.size > 0
}

/** True where the provider refused a capture of the payment because it refuses Restro's access. */
export async function accessRefused(stx: ServiceTx, id: string): Promise<boolean> {
  const captures = await stepsNamed(stx, id, 'capture')
  return captures.some((row) => row.outcome === 'refused' && isAccountRefusal(row.answer))
}

/**
 * True while the provider refuses Restro's access as far as is known: the latest definite answer to a
 * capture (done or refused), on any card of the payment, is such a refusal. A capture that got no
 * answer, or a read of a hold, says nothing about it.
 */
export async function accessStillRefused(stx: ServiceTx, id: string): Promise<boolean> {
  const captures = await stepsNamed(stx, id, 'capture')
  const last = captures.findLast((row) => row.outcome === 'done' || row.outcome === 'refused')
  return last?.outcome === 'refused' && isAccountRefusal(last.answer)
}
