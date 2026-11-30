// What the worker records about one supporter's held money (ticket #521; D163, rule 8).
//
// **This file is where #521's acceptance criterion lives.** "A hold can only be captured by a
// play-mark": `captureSongHold` refuses unless `songPaymentStep` answers `capture` for this
// supporter, and that function answers `capture` for a request marked played and for nothing else —
// not for a refusal, not for a withdrawal, not for the ninety-minute release, not for the night's
// sweep, and not even for a played request while the sixty seconds to undo the mark are still
// running. There is no second road to a capture, and a property test walks every command path to
// prove it (`capture-paths.test.ts`).
//
// **A release is never a refund** (decision log row 1.18): nothing was taken, so there is nothing
// to give back. The Log says `released`, and the refund kinds of the paying side are never written
// by a song command.
//
// The provider call itself is SR-3's, outside any transaction (rule 7, D127). These two commands
// only write down what it answered, as compare-and-sets on the payment's state, so a job whose
// answer was lost can run again and change nothing (`by_state`).

import { payments, songSupports } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { recordRetainUntil } from '../log'
import { accepted, refused, type ServiceResult } from '../results'
import {
  lockRequestOnItsNight,
  refuse,
  type SongReason,
  type SongRequest,
  type SongSupport,
  songCaptureMinor,
  songPaymentStep,
} from './rows'

/** What the worker read back from the provider after taking the money. */
export interface CaptureSongHoldRequest {
  readonly paymentId: string
  /** What was actually taken, in minor units (rule 8): never above what the card holds. */
  readonly capturedMinor: number
}

/** What the worker read back after letting a hold go. */
export interface ReleaseSongHoldRequest {
  readonly paymentId: string
  readonly reason: SongReason
}

/** The states a song payment may still be taken from: our hold stands, or may still stand. */
const CAPTURABLE_STATES: readonly string[] = ['held', 'cancelling']

/** The states a song payment may still be let go from. */
const RELEASABLE_STATES: readonly string[] = ['priced', 'awaiting_guest', 'held', 'cancelling']

/**
 * Records that this supporter's money was taken. Refused unless the request it belongs to was
 * marked played and the undo window has closed (`songPaymentStep`), and refused `payment_mismatch`
 * when the amount is not the one the play-mark makes due — a capture above what the guest agreed to
 * is never written down as if it were right.
 */
export async function captureSongHold(
  stx: ServiceTx,
  command: CaptureSongHoldRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request, support } = locked
  if (payment.state === 'captured') {
    return accepted(null, { details: { state: 'captured', already: true } })
  }
  if (!CAPTURABLE_STATES.includes(payment.state)) return refuse('hold_settled')
  if (songPaymentStep(request, support, await stx.dbNow()) !== 'capture') {
    return refuse('capture_not_due')
  }
  const due = songCaptureMinor(request, support)
  if (command.capturedMinor <= 0 || command.capturedMinor > due) {
    return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
  }

  await settleSongPayment(stx, payment.id, 'captured', {
    capturedMinor: command.capturedMinor,
    reason: null,
  })
  await stx.log({
    kind: 'song_request.money',
    songRequestId: request.id,
    paymentId: payment.id,
    fromState: payment.state,
    toState: 'captured',
    details: {
      capturedMinor: command.capturedMinor,
      dueMinor: due,
      greetingMinor: support.greetingMinor,
      currency: payment.currency ?? request.currency,
    },
  })
  return accepted(null, { details: { state: 'captured', capturedMinor: command.capturedMinor } })
}

/**
 * Records that this supporter's hold was let go. Always safe to write down, whichever way the hold
 * ended at the provider: what matters is that the Log says `released` and never `refunded`, because
 * no money of this guest was ever taken (row 1.18).
 */
export async function releaseSongHold(
  stx: ServiceTx,
  command: ReleaseSongHoldRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request } = locked
  if (payment.state === 'released') {
    return accepted(null, { details: { state: 'released', already: true } })
  }
  if (!RELEASABLE_STATES.includes(payment.state)) return refuse('hold_settled')

  await settleSongPayment(stx, payment.id, 'released', { reason: command.reason })
  await stx.log({
    kind: 'song_request.money',
    songRequestId: request.id,
    paymentId: payment.id,
    fromState: payment.state,
    // Never `refunded`: nothing was taken, so there is nothing to give back (row 1.18).
    toState: 'released',
    reason: command.reason,
    details: {
      amountMinor: payment.amountMinor ?? 0,
      currency: payment.currency ?? request.currency,
    },
  })
  return accepted(null, { details: { state: 'released' } })
}

// ---------------------------------------------------------------------------------------------

/**
 * Locks the payment, then its request's night, then its request, in the fixed order
 * (`lock-order.ts`: a payment ranks before the rows it is for, as a prepayment's does), and reads
 * the supporter's own row with them.
 */
async function lockSongPayment(
  stx: ServiceTx,
  paymentId: string,
): Promise<
  | {
      readonly payment: typeof payments.$inferSelect
      readonly request: SongRequest
      readonly support: SongSupport
    }
  | { readonly refusal: 'payment_missing' | 'request_missing' | 'support_payment_missing' }
> {
  stx.rows.claim('payment', [paymentId])
  const [payment] = await stx.tx
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.id, paymentId),
        eq(payments.venueId, stx.venueId),
        eq(payments.kind, 'song_request'),
      ),
    )
    .for('update')
  if (payment === undefined || payment.songRequestId === null) return { refusal: 'payment_missing' }
  const locked = await lockRequestOnItsNight(stx, payment.songRequestId)
  if ('refusal' in locked) return { refusal: 'request_missing' }
  const [support] = await stx.tx
    .select()
    .from(songSupports)
    .where(
      and(
        eq(songSupports.songRequestId, locked.request.id),
        eq(songSupports.paymentId, payment.id),
      ),
    )
  if (support === undefined) return { refusal: 'support_payment_missing' }
  return { payment, request: locked.request, support }
}

/** Writes a song payment's final state, as the paying side settles one. */
async function settleSongPayment(
  stx: ServiceTx,
  paymentId: string,
  state: 'captured' | 'released',
  set: Partial<typeof payments.$inferInsert>,
): Promise<void> {
  await stx.tx
    .update(payments)
    .set({
      state,
      formValues: null,
      settledAt: sql`now()`,
      retainUntil: recordRetainUntil(await stx.dbNow()),
      ...set,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, paymentId))
}
