// What the payment's own steps say about its captures (`payment_steps`, append-only): whether one has
// no answer yet, and whether the provider refuses Restro's access (#1290). Core judges by these rows
// and never by the worker's word, so nothing reads as not charged, and no guest is asked for another
// card, while the rows say otherwise.

import {
  PAYMENT_FINAL_STATES,
  paymentHolds,
  paymentSteps,
  type payments,
  type ReadTx,
} from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { isAccountRefusal } from '../account-refusals'
import { captureUnanswered } from '../capture-answers'

type PaymentRow = typeof payments.$inferSelect

/** What these reads need: a command's transaction, or a guest read's (`guest-stopped.ts`). */
interface StepReads {
  readonly tx: Pick<ReadTx, 'select'>
}

/**
 * The step that says Restro will never charge a payment (#1290). Written only by `recordStopped`
 * (`capture-stop-rule.ts`): it is no name `payment.step` takes (`PAYMENT_STEP_NAMES`), and no call
 * to the provider stands behind it.
 */
export const CAPTURE_STOPPED_STEP = 'stopCapture'

/**
 * True once Restro recorded that it will never charge the payment (#1290): no capture is tried from
 * then on, of the payment or of any card of a group payment, whether or not paying works again.
 * Read under the payment's lock wherever something is decided on it.
 */
export async function captureStopped(stx: StepReads, id: string): Promise<boolean> {
  const [step] = await stx.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, CAPTURE_STOPPED_STEP)))
    .limit(1)
  return step !== undefined
}

/** True once a close of the payment's bill was attempted: from then on it is never undone (#111). */
export async function closeAttempted(stx: StepReads, id: string): Promise<boolean> {
  const [step] = await stx.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, 'payAndClose')))
    .limit(1)
  return step !== undefined
}

/** True for a payment in a final state (`PAYMENT_FINAL_STATES`). */
export function isFinalPaymentState(state: string): boolean {
  return (PAYMENT_FINAL_STATES as readonly string[]).includes(state)
}

/**
 * A bill closed on the till before its money was taken (D127's earlier order, in flight when D202
 * shipped): seen closed, or a manager answered "Receipt printed".
 */
export function billClosedUntaken(
  payment: Pick<PaymentRow, 'state' | 'reason' | 'capturedMinor'>,
): boolean {
  return (
    payment.capturedMinor === null &&
    (payment.state === 'closed' ||
      (payment.state === 'unconfirmed' && payment.reason === 'receipt_printed'))
  )
}

/** The outcomes of the payment's steps called `name`, oldest first, by card (null: its own). */
export async function stepsNamed(stx: StepReads, id: string, name: string): Promise<StepRow[]> {
  return await stx.tx
    .select({
      holdId: paymentSteps.holdId,
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
      at: paymentSteps.at,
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
  stx: StepReads,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<{
  readonly unanswered: ReadonlySet<string | null>
  readonly released: ReadonlySet<string | null>
}> {
  const captures = await stepsNamed(stx, payment.id, 'capture')
  const releases = await stepsNamed(stx, payment.id, 'release')
  const holds =
    payment.sharedMinor === null
      ? []
      : await stx.tx
          .select({ id: paymentHolds.id, state: paymentHolds.state })
          .from(paymentHolds)
          .where(eq(paymentHolds.paymentId, payment.id))
  return answersIn({ captures, releases, holds })
}

/** One recorded step of a payment, as far as its answer goes. */
export interface StepAnswer {
  readonly holdId: string | null
  readonly outcome: string
  readonly answer: string | null
}

/** `StepAnswer` with when the step was recorded, on the database's clock. */
export interface StepRow extends StepAnswer {
  readonly at: Date
}

/** `captureAnswers` of rows already read: one payment's captures, releases and shared cards. */
export function answersIn({
  captures,
  releases,
  holds,
}: {
  readonly captures: readonly StepAnswer[]
  readonly releases: readonly StepAnswer[]
  readonly holds: readonly { readonly id: string; readonly state: string }[]
}): {
  readonly unanswered: ReadonlySet<string | null>
  readonly released: ReadonlySet<string | null>
} {
  const released = new Set<string | null>()
  for (const row of releases) {
    const landed = row.outcome === 'unknown' && row.answer === 'landed'
    if (row.outcome === 'done' || landed) released.add(row.holdId)
  }
  const over = new Set(released)
  for (const row of captures) {
    if (row.outcome === 'unknown' && row.answer === 'gone') over.add(row.holdId)
  }
  for (const hold of holds) {
    if (hold.state === 'captured' || hold.state === 'released') over.add(hold.id)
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
  stx: StepReads,
  payment: Pick<PaymentRow, 'id' | 'sharedMinor'>,
): Promise<boolean> {
  return (await captureAnswers(stx, payment)).unanswered.size > 0
}

/** True where the provider refused a capture of the payment because it refuses Restro's access. */
export async function accessRefused(stx: StepReads, id: string): Promise<boolean> {
  const captures = await stepsNamed(stx, id, 'capture')
  return captures.some((row) => row.outcome === 'refused' && isAccountRefusal(row.answer))
}

/**
 * True while the provider refuses Restro's access as far as is known: the latest definite answer to a
 * capture (done or refused), on any card of the payment, is such a refusal. A capture that got no
 * answer, or a read of a hold, says nothing about it.
 */
export async function accessStillRefused(stx: StepReads, id: string): Promise<boolean> {
  const captures = await stepsNamed(stx, id, 'capture')
  const last = captures.findLast((row) => row.outcome === 'done' || row.outcome === 'refused')
  return last?.outcome === 'refused' && isAccountRefusal(last.answer)
}
