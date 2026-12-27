// What the worker records about one guest's held money (ticket #521; D163, rule 8).
//
// **This file is where #521's acceptance criterion lives.** "A hold can only be captured by a
// play-mark": `captureSongHold` refuses unless `songPaymentStep` answers `capture` for this
// guest, and that function answers `capture` for a request marked played and for nothing else —
// not for a refusal, not for a withdrawal, not for the ninety-minute release, not for the night's
// sweep, and not even for a played request while the sixty seconds to undo the mark are still
// running. There is no second road to a capture, and a property test walks every command path to
// prove it (`capture-paths.test.ts`).
//
// **A release is never a refund** (decision log row 1.18): nothing was taken, so there is nothing
// to give back. The Log says `released`, and the refund kinds of the paying side are never written
// by a song command.
//
// The provider calls themselves are the worker's, outside any transaction (rule 7, D127). Every
// command here only writes down what the provider answered, as compare-and-sets on the payment's
// state, so a job whose answer was lost can run again and change nothing (`by_state`).
//
// **Ticket #523 added the rest of the hold's life to this file on purpose**, rather than beside it:
// the guardrail that keeps the capture road single (`capture-paths.test.ts`) reads this folder file
// by file and allows the word `captured` in this one alone. Keeping the hold's creation, its
// reading and its ending here keeps that guardrail literally true instead of widening it, and keeps
// every write of a song's money under one lock helper (`lockSongPayment`).
//
// **A hold the provider refused over the guest's own email is a defect of ours, and Restro's team
// is told of it** (`songHoldEmailRefused`, #915; D189 point 1a). It is a tripwire and nothing more:
// the request ends as any refused hold ends, and the alert carries nothing of the guest.
//
//   priced          the worker makes the provider's hold (`createHold`) → `songs.hold_created`, and
//                   the guest's card form waits; refused or unanswered, the hold ends before it
//                   began (`songs.hold_unknown`, or a release with the provider's own reason)
//   awaiting_guest  the reading (`songs.hold_checked`): a hold for exactly the price → `held`, which
//                   is the moment the request reaches the DJ's lists (D207); the provider's own
//                   cancel → released; the form's time running out → cancelling, because the
//                   provider's payment is still open for a card (#1213). A declined card changes
//                   nothing before that: the form takes another
//   held            `songPaymentStep` decides: the play-mark captures, everything else releases.
//                   Before the provider's authorisation deadline the hold is read back, so a hold
//                   the provider has dropped is never mistaken for money still frozen
//   cancelling      a hold that stands or may still come to stand, and is not wanted
//                   (`CANCELLING_FROM` says why): found, let go, released
//
// **A payment no `song_supports` row names is money nobody wants** (#1233). A guest has one row behind
// a request, so asking again puts a new payment on it and leaves the first one behind, whatever state
// it was in. It is found through its own `song_request_id`, let go like any hold, and never held,
// taken or counted from then on.
//
// **The money is asked for only when no undo can be accepted any more** (`songHoldDue`, #1241): some
// seconds after the DJ's minute, by the database's clock, with the night in hand.

import { createHash } from 'node:crypto'

import {
  alerts,
  paymentSteps,
  payments,
  SONG_STANDING_PAYMENT_STATES,
  songPrices,
  songRequests,
  songSupports,
} from '@restro/db'
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import { captureUnanswered } from '../../capture-answers'
import { newId } from '../../ids'
import { ACCESS_REMOVED_REASON, accountRemoved, raiseOutcomeUnknown } from '../account-removed'
import {
  cardFormOverdue,
  PAYMENT_STUCK_KIND,
  PAYMENT_STUCK_MS,
  SONG_HOLD_EMAIL_REFUSED_KIND,
} from '../alert-rules'
import { captureStopped } from '../capture-state'
import { stopHeldWhilePaused } from '../capture-stop-rule'
import type { ServiceTx } from '../definition'
import { recordRetainUntil } from '../log'
import {
  lastCallOf,
  logChargeNotRecorded,
  logNotEnded,
  logTeamTold,
  type NotEndedCode,
} from '../payment-trace'
import { accepted, refused, type ServiceResult } from '../results'
import { causeOfEnding, removalOf } from '../stop-cause'
import {
  clockNow,
  fillAwaitingSet,
  firstStandingPaymentOf,
  lockRequestOnItsNight,
  readSongSettings,
  refuse,
  restateStandingMoney,
  SONG_MONEY_REASONS,
  SONG_TAKE_AFTER_MS,
  type SongMoneyReason,
  type SongNight,
  type SongRequest,
  type SongSupport,
  songPaymentStep,
} from './rows'

/**
 * How long the guest has at the card form before his hold is let go (D127, as a booking's
 * prepayment counts it). A song request is one tap in a dark room, so the window is the same ten
 * minutes rather than a shorter one invented here.
 */
export const SONG_FORM_MS = 10 * 60_000

/**
 * How long before the provider's own authorisation deadline a standing hold is read back
 * (ticket #523). An authorisation expires; the money is then no longer frozen, whatever Restro's
 * row says. Reading it back an hour early leaves room for a failed read and its retries, and is far
 * inside every documented hold lifetime (the provider's `holdDays`, 7 for the one provider Restro
 * has: `packages/payments/stripe/src/provider.ts`).
 */
export const SONG_RECONCILE_BEFORE_MS = 60 * 60_000

/** What the worker read back from the provider after taking the money. */
export interface CaptureSongHoldRequest {
  readonly paymentId: string
  /** What was actually taken, in minor units (rule 8): never above what the card holds. */
  readonly capturedMinor: number
}

/** What the worker read back after letting a hold go. */
export interface ReleaseSongHoldRequest {
  readonly paymentId: string
  readonly reason: SongMoneyReason
}

/** The states a song payment may still be taken from: our hold stands, or may still stand. */
const CAPTURABLE_STATES: readonly string[] = ['held', 'cancelling']

/** The states a song payment may still be let go from. */
const RELEASABLE_STATES: readonly string[] = ['priced', 'awaiting_guest', 'held', 'cancelling']

/**
 * Records that this guest's money was taken. Refused unless the request it belongs to was
 * marked played and the undo window has closed (`songPaymentStep`), refused where no guest's row
 * names the payment any more, and refused `payment_mismatch`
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
  if (support === null || songPaymentStep(request, support, await stx.dbNow()) !== 'capture') {
    // Money the provider says it took where no play-mark allows it. The refusal rolls this
    // handler's writes back, so the alert is carried over it (`keepOnRefusal`).
    stx.keepOnRefusal(() => tellRestro(stx, payment, request.id, 'capture_not_due'))
    return refuse('capture_not_due')
  }
  // **The whole hold, or none of it** (D203): this guest's hold stood for one order — a song's
  // price, or a greeting's — and the mark on that order is what makes it due. No share of it is
  // ever kept back for words on another row.
  const due = support.amountMinor
  if (command.capturedMinor > due) {
    stx.keepOnRefusal(() => tellRestro(stx, payment, request.id, 'captured_above_due'))
    return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
  }
  if (command.capturedMinor <= 0) {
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
      currency: payment.currency ?? request.currency,
    },
  })
  return accepted(null, { details: { state: 'captured', capturedMinor: command.capturedMinor } })
}

/** Which hold the worker asks about before it takes it. */
export interface SongHoldDueRequest {
  readonly paymentId: string
}

/**
 * `songs.hold_due`: the worker's last look before it asks the provider for the money (#1241). It
 * answers `due`, or how many milliseconds are left (`leftMs`), or neither where this money is not to
 * be taken at all: not played, the mark undone, the guest gone, the hold no longer standing.
 *
 * **Once it answers `due`, no undo of that mark can be accepted.** Both take the night's row first and
 * then read the database's clock against `SONG_TAKE_AFTER_MS`: an undo that had the night before this
 * look has committed, and this look finds no mark; one that gets the night after it reads a time that
 * is no earlier, and is refused. Nothing else takes a mark back. It writes nothing.
 */
export async function songHoldDue(
  stx: ServiceTx,
  command: SongHoldDueRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request, support } = locked
  const never = accepted(null, { details: { due: false, leftMs: null } })
  if (payment.state !== 'held' || support === null || request.markedAt === null) return never
  const takeAt = new Date(request.markedAt.getTime() + SONG_TAKE_AFTER_MS)
  if (songPaymentStep(request, support, takeAt) !== 'capture') return never
  const leftMs = Math.max(0, takeAt.getTime() - (await clockNow(stx)).getTime())
  return accepted(null, { details: { due: leftMs === 0, leftMs } })
}

/**
 * Records that this guest's hold was let go. Always safe to write down, whichever way the hold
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
    ...(await endingCause(stx, payment, 'released', command.reason)),
    details: {
      amountMinor: payment.amountMinor ?? 0,
      currency: payment.currency ?? request.currency,
    },
  })
  // This money has left the request. Where it was the last that could bring it to the DJ, the request
  // ends with it and the song can be asked for again (D207); otherwise its release time is recounted
  // and a song that only this money had moved to the paid block goes back to the free one (D199). A
  // place in the DJ's set is not filled here: only a waiting request can end or be demoted, and a
  // waiting one holds none. A request already settled — the
  // ninety minutes, the night's sweep, a mark — is left alone by the restate itself: it has gone
  // from the queue, and the hold being let go is the consequence of that, not a reason to demote.
  // A venue with no song settings runs no requests at all, so there is nothing to restate.
  const settings = await readSongSettings(stx)
  if (settings !== null) await restateStandingMoney(stx, request, settings)
  return accepted(null, { details: { state: 'released' } })
}

/** What a song payment's ending links to: the entry of what stopped it, or nothing (#1290). */
const endingCause = (
  stx: ServiceTx,
  payment: Pick<
    typeof payments.$inferSelect,
    'id' | 'state' | 'providerKind' | 'providerAccountRef'
  >,
  to: string,
  reason: string,
) => causeOfEnding(stx, { paymentId: payment.id, from: payment.state, to, reason, kept: payment })

/**
 * `songs.account_gone` (D213, #1290): the venue removed Restro at the account this payment was asked
 * at, so nothing can be read or let go there any more, and the payment ends by what is known.
 * `not_charged` where the money was never asked for or every ask was refused, a song still waiting
 * for the DJ included; `outcome_unknown` where an ask had no answer, and Restro's team is told.
 *
 * **`outcome_unknown` is written only on a request that is played.** Any payment ended outside the
 * standing states counts as over with nothing taken (`moneyIsOver`), so on another request it would
 * let the guest ask and pay again though their card may have been charged. Not ended there
 * (`request_not_played`), never written as another ending: the payment stays open and visible.
 *
 * Where it is not ended the command is accepted, changes nothing on the payment, answers why
 * (`notEnded`) and keeps it on the payment (`logNotEnded`): a refusal would leave no trace.
 */
export async function songAccountGone(
  stx: ServiceTx,
  command: { readonly paymentId: string },
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request } = locked
  if (payment.settledAt !== null) {
    return accepted(null, { details: { state: payment.state, changed: false } })
  }
  const notEnded = async (code: NotEndedCode) => {
    const traced = { ...payment, songRequestId: request.id }
    await logNotEnded(stx, traced, code, await removalOf(stx, payment))
    return accepted(null, { details: { state: payment.state, changed: false, notEnded: code } })
  }
  if (payment.providerAccountRef === null) return notEnded('account_unrecorded')
  if (payment.capturedMinor !== null) return notEnded('payment_captured')
  const account = { providerKind: payment.providerKind, accountRef: payment.providerAccountRef }
  if (!(await accountRemoved(stx, account))) return notEnded('account_not_removed')
  const captures = await stx.tx
    .select({ outcome: paymentSteps.outcome, answer: paymentSteps.answer })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, payment.id), eq(paymentSteps.step, 'capture')))
  const unknown = captureUnanswered(captures)
  if (unknown && request.status !== 'played') return notEnded('request_not_played')

  const state = unknown ? 'outcome_unknown' : 'not_charged'
  // The phone tells a guest whose second hold was on the same card by this reason (#747), so it
  // stays. The Log below still says why the payment ended.
  const reason = !unknown && payment.reason === SAME_CARD ? SAME_CARD : ACCESS_REMOVED_REASON
  await settleSongPayment(stx, payment.id, state, { reason })
  await stx.log({
    kind: 'song_request.money',
    songRequestId: request.id,
    paymentId: payment.id,
    fromState: payment.state,
    toState: state,
    reason: ACCESS_REMOVED_REASON,
    ...(await endingCause(stx, payment, state, ACCESS_REMOVED_REASON)),
    details: {
      amountMinor: payment.amountMinor ?? 0,
      currency: payment.currency ?? request.currency,
    },
  })
  if (unknown) {
    await raiseOutcomeUnknown(stx, {
      id: payment.id,
      tableId: null,
      sittingId: null,
      songRequestId: request.id,
    })
  }
  // As a release: this money has left the request, which may end with it or be recounted.
  const settings = await readSongSettings(stx)
  if (settings !== null) await restateStandingMoney(stx, request, settings)
  return accepted(null, { details: { state, changed: true } })
}

/**
 * **A free song becomes a paid one when a paying guest's card is confirmed** (D199, moved from the
 * tap to here by D207), and this is the one write that does it. It is reached from the hold itself,
 * and from the undo of a play-mark for a hold that landed while the song was marked
 * (`moveToPaidOnItsHold`). Answers what the request is afterwards, or null where it did not move:
 * already paid, already over, or a guest who has taken their ask back and whose money is on its way
 * back with it.
 *
 * The kind of a request lives in `is_free` alone and `queueOrder` splits its two blocks on it. The
 * first asker's own `song_supports` row is untouched and stays free: they are never charged, and
 * what they gain is a place number, because every paid request has one and no free one does (D162).
 * A song the DJ already has becomes paid too — the hold is as good and is taken when it plays — and
 * its place does not change, the set having no order inside it (D164).
 *
 * The amount is this guest's own, and the price row is the one it was charged from: the row that
 * stood when they tapped, whatever the venue has done to its price since. `now()` is a
 * transaction's start, so a price written a moment after the tap's transaction began may have been
 * the one it read; the row therefore has to carry the amount that was charged, the one standing at
 * the tap comes first, and the nearest one after it is the answer to that race. Compared in the
 * database, where a moment keeps its microseconds.
 *
 * No such row cannot happen, price rows never being deleted or re-priced. If it did, the song stays
 * in the free block: a hold the provider has made must be written down whatever else is unclear.
 */
async function moveToPaid(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  request: SongRequest,
  support: SongSupport,
): Promise<SongRequest | null> {
  if (!request.isFree || request.settledAt !== null || support.withdrawnAt !== null) return null
  const stoodAtTheTap = sql`(${songPrices.startedAt} <= ${payments.createdAt}
    and (${songPrices.endedAt} is null or ${songPrices.endedAt} > ${payments.createdAt}))`
  const [price] = await stx.tx
    .select({ id: songPrices.id })
    .from(songPrices)
    .innerJoin(
      payments,
      and(eq(payments.tenantId, songPrices.tenantId), eq(payments.venueId, songPrices.venueId)),
    )
    .where(
      and(
        eq(songPrices.venueId, stx.venueId),
        eq(payments.id, payment.id),
        eq(songPrices.requestMinor, support.amountMinor),
      ),
    )
    .orderBy(
      desc(stoodAtTheTap),
      sql`abs(extract(epoch from ${songPrices.startedAt} - ${payments.createdAt}))`,
    )
    .limit(1)
  if (price === undefined) return null
  const [moved] = await stx.tx
    .update(songRequests)
    .set({
      isFree: false,
      amountMinor: support.amountMinor,
      priceId: price.id,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
    .returning()
  return moved ?? null
}

/**
 * The same move for a song put back to waiting by an undone play-mark (D164, D207). A card confirmed
 * inside the undo window finds the song played, and a played song does not change block; once it is
 * waiting again, that guest's hold stands on it like any other and has to give it a place. Where
 * several stand, the earliest payment names the amount and the price: the same one the paid block
 * breaks its ties by (`firstStandingPaymentAt`).
 *
 * The caller holds the request on its night. Null where nothing moved.
 */
export async function moveToPaidOnItsHold(
  stx: ServiceTx,
  request: SongRequest,
): Promise<SongRequest | null> {
  if (!request.isFree) return null
  const paymentId = await firstStandingPaymentOf(stx, request.id)
  if (paymentId === null) return null
  const [row] = await stx.tx
    .select({ payment: payments, support: songSupports })
    .from(payments)
    .innerJoin(
      songSupports,
      and(eq(songSupports.tenantId, payments.tenantId), eq(songSupports.paymentId, payments.id)),
    )
    .where(and(eq(payments.id, paymentId), eq(songSupports.songRequestId, request.id)))
  return row === undefined ? null : await moveToPaid(stx, row.payment, request, row.support)
}

// ---------------------------------------------------------------------------------------------
// The hold itself: made, read, and ended before it began

/**
 * What a provider may say one payment is doing (`ProviderPayment['status']`). It lives here, with
 * the one function allowed to write a capture down, so that the word stays in this file alone: the
 * command's schema reads this list rather than repeating it (`capture-paths.test.ts`).
 */
export const SONG_HOLD_READING_STATUSES = [
  'awaiting_guest',
  'held',
  'captured',
  'released',
  'failed',
] as const

/** The provider's reading of one song payment (`ProviderPayment`, restated field by field). */
export interface SongHoldReading {
  readonly ref: string
  readonly status: (typeof SONG_HOLD_READING_STATUSES)[number]
  readonly needsGuestAction: boolean
  readonly currency: string
  readonly amountMinor: number
  readonly heldMinor: number
  readonly capturedMinor: number
  readonly captureBefore: string | null
  readonly threeDs: string | null
  readonly authorisationCode: string | null
  /** The provider's key for the card behind it (#747); null never matches anything. */
  readonly cardKey: string | null
}

/** The hold the worker made at the provider, and the values the guest's card form needs. */
export interface SongHoldCreatedRequest {
  readonly paymentId: string
  readonly providerPaymentRef: string
  readonly formValues: Readonly<Record<string, string>>
}

/** What the provider says about this payment now. */
export interface SongHoldCheckedRequest {
  readonly paymentId: string
  readonly reading: SongHoldReading
}

/**
 * Why a hold that may still stand is handed to the release, and the states it may be handed from.
 *
 * - `hold_unknown`: the hold's own call had no answer (D127 3.9), so a hold may stand at the
 *   provider with nothing in Restro pointing at it.
 * - `capture_refused`: the song played, the provider refused the capture, and its reading still
 *   shows the hold standing (#523). The venue lost the sale and nothing was taken - but
 *   the card must not stay frozen for the provider's whole authorisation lifetime, so the hold is
 *   only *asked* to end here. The worker's release settles it `released` once the provider has let
 *   it go, by its own answer or by a reading: a pending release is never money already back.
 */
const CANCELLING_FROM = {
  hold_unknown: ['priced', 'awaiting_guest'],
  capture_refused: ['held'],
  /**
   * Restro will never charge this payment (`payment.stop_capture`, #1290), so its hold is let go
   * instead of captured, and a card form still on its way or open is given up. Only with that
   * record: without it the song's money is still to be taken.
   */
  paying_unavailable: ['priced', 'awaiting_guest', 'held'],
  /**
   * The same card already stands behind this request (#747): the hold is read as held at the
   * provider, but it does not count, so it is only *asked* to end here and the release settles it.
   */
  same_card: ['awaiting_guest'],
  /**
   * The card form's time is over (#1213). The provider's payment is still open, after a decline
   * too, so a bank that approves late could still freeze the guest's money: it is cancelled there
   * first, and the release settles it.
   */
  card_not_completed: ['awaiting_guest'],
  /**
   * The guest took their ask back and asked again, so no row names this payment (#1233). Whatever the
   * card form or the hold's own call may still bring, nobody wants it.
   */
  guest_withdrew: ['priced', 'awaiting_guest'],
} as const satisfies Readonly<Record<string, readonly string[]>>

/** Why a hold is handed to the release without being settled. */
export type SongCancellingReason = keyof typeof CANCELLING_FROM

/** Every such reason: whatever `CANCELLING_FROM` knows, and nothing else. */
export const SONG_CANCELLING_REASONS = Object.keys(CANCELLING_FROM) as [
  SongCancellingReason,
  ...SongCancellingReason[],
]

/**
 * The reasons the **worker** may ask for, for the command's schema. `same_card` is not one of them
 * (#747): it is decided inside `songHoldChecked`, against the card behind the hold, and a command
 * that could ask for it from outside would put that label - and the guest's "this song was already
 * asked for with this card" - on a hold nothing was ever compared for. Nor is `card_not_completed`
 * (#1213): it is decided in the same place, against the form's own clock, and asked for from outside
 * it would cancel a form the guest still has time on. `guest_withdrew` may be asked for, because the
 * command itself makes sure of it: it changes nothing while a guest's row names the payment (#1233).
 * So may `paying_unavailable`: it changes nothing unless the payment's capture is stopped (#1290).
 * `satisfies` keeps the two lists honest.
 *
 * `songs.release_hold` keeps the full `SONG_MONEY_REASONS` on purpose, and that is not a gap: the
 * worker's release relays the label this transaction already decided (`releaseReason` ->
 * `songReleaseReason` reads the payment's own reason first), so `same_card` has to be sendable
 * there. What is closed here is the one place the worker could have *originated* it.
 */
export const SONG_CANCELLING_ASKS = [
  'hold_unknown',
  'capture_refused',
  'guest_withdrew',
  'paying_unavailable',
] as const satisfies readonly SongCancellingReason[]

/** A hold that may still stand at the provider: it is found and let go. */
export interface SongHoldUnknownRequest {
  readonly paymentId: string
  /** Default `hold_unknown`, which is the only reason the hold's own call can have. */
  readonly reason?: SongCancellingReason
}

/**
 * When a standing hold must be read back from the provider: `SONG_RECONCILE_BEFORE_MS` before the
 * provider's own authorisation deadline. Null where the provider named no deadline, which is the
 * only honest answer — Restro never invents one. Pure.
 */
export function songHoldReconcileAt(payment: { readonly captureBefore: Date | null }): Date | null {
  if (payment.captureBefore === null) return null
  return new Date(payment.captureBefore.getTime() - SONG_RECONCILE_BEFORE_MS)
}

/**
 * True when a standing hold is to be read back now: its deadline is near enough, or already past.
 * A hold with no named deadline is never due by the clock — the night's sweep ends it instead. Pure.
 */
export function songHoldReconcileDue(
  payment: { readonly captureBefore: Date | null },
  now: Date,
): boolean {
  const at = songHoldReconcileAt(payment)
  return at !== null && now.getTime() >= at.getTime()
}

/**
 * The reason a release is written with. The hold's own ending wins where the payment already
 * carries one (`cancelling` after an unanswered call), then the guest's withdrawal, which is also
 * what left a payment with no row of theirs to name it (null), then the request's own reason — which
 * every path that settles a request sets (`door.ts`, `queue.ts`). A request still open with nothing
 * to say means the hold is ending for the provider's sake alone, and `fallback` names which. Pure.
 */
export function songReleaseReason(
  payment: { readonly reason: string | null },
  request: Pick<SongRequest, 'reason'>,
  support: Pick<SongSupport, 'withdrawnAt'> | null,
  fallback: SongMoneyReason,
): SongMoneyReason {
  const known = (code: string | null): SongMoneyReason | null =>
    code !== null && (SONG_MONEY_REASONS as readonly string[]).includes(code)
      ? (code as SongMoneyReason)
      : null
  return (
    known(payment.reason) ??
    (support === null || support.withdrawnAt !== null ? 'guest_withdrew' : null) ??
    known(request.reason) ??
    fallback
  )
}

/**
 * `songs.hold_created`: the provider's hold is made and the guest's card form may open. A payment
 * already carrying another provider payment is a mismatch rather than an overwrite: two holds on
 * one guest's money is exactly what must never be written down as one. One whose capture was stopped
 * meanwhile (#1290) opens no form: it goes to the release with the provider's reference.
 */
export async function songHoldCreated(
  stx: ServiceTx,
  command: SongHoldCreatedRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request } = locked
  if (
    payment.providerPaymentRef !== null &&
    payment.providerPaymentRef !== command.providerPaymentRef
  ) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (payment.state === 'priced' && (await captureStopped(stx, payment.id))) {
    await stx.tx
      .update(payments)
      .set({ providerPaymentRef: command.providerPaymentRef, ...stx.provenance })
      .where(eq(payments.id, payment.id))
    return await songHoldUnknown(stx, { paymentId: payment.id, reason: 'paying_unavailable' })
  }
  if (payment.state === 'priced') {
    const ends = new Date((await stx.dbNow()).getTime() + SONG_FORM_MS)
    await stx.tx
      .update(payments)
      .set({
        state: 'awaiting_guest',
        providerPaymentRef: command.providerPaymentRef,
        formValues: command.formValues,
        confirmBy: ends,
        sessionEndsAt: ends,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    await stx.log({
      kind: 'song_request.money',
      songRequestId: request.id,
      paymentId: payment.id,
      fromState: 'priced',
      toState: 'awaiting_guest',
      details: { amountMinor: payment.amountMinor ?? 0, currency: payment.currency },
    })
    return accepted(null, { details: { state: 'awaiting_guest', changed: true } })
  }
  // A hold whose call had no answer was marked `cancelling` before this answer arrived: the
  // reference is still written down, so the release can find what to let go.
  if (payment.state === 'cancelling' && payment.providerPaymentRef === null) {
    await stx.tx
      .update(payments)
      .set({
        providerPaymentRef: command.providerPaymentRef,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    return accepted(null, { details: { state: 'cancelling', changed: true } })
  }
  return accepted(null, { details: { state: payment.state, changed: false } })
}

/**
 * `songs.hold_checked`: what the provider says about this payment now.
 *
 * - **Money the provider says it took** goes to `captureSongHold` and nowhere else, so even a
 *   capture Restro did not ask for is written down only where the play-mark allows it. Refused, the
 *   answer says `capture_not_due` and the worker raises it: money moved that no play-mark justifies.
 * - **At the card form**: a hold for exactly the price, in the right currency, becomes `held` and
 *   records the provider's authorisation deadline, which is what the reconciliation later reads.
 *   This is the moment the request stands (D207): a free song this guest pays for becomes a paid
 *   one, and the DJ's set is filled, which is how a paid song reaches the DJ at all. It is read
 *   before the form's clock, so a card confirmed just as the time ran out still counts.
 * - **At the card form with no hold**: a payment the provider itself has cancelled releases. A
 *   declined one (`failed`) is not over: the provider keeps it open for another card, and so does
 *   the form until its time runs out. Then the payment is marked `cancelling`, never `released`:
 *   only the provider can say that no card can be held on it any more (#1213).
 * - **Held**: a hold the provider no longer holds is released `hold_expired` — and it is released
 *   only on a reading that shows it gone, never on a release Restro merely asked for (the ticket's
 *   "never confuse a pending release with money already back").
 * - **At the card form, with no guest's row naming the payment** (#1233): it is given up whatever the
 *   reading says, a hold included, because a guest who asked again pays with the new one.
 * - **At the card form, its capture stopped** (#1290, D214): given up the same way, since the card
 *   would never be charged. A hold that lands while paying is stopped is recorded as such with it.
 */
export async function songHoldChecked(
  stx: ServiceTx,
  command: SongHoldCheckedRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request, night, support } = locked
  const read = command.reading
  if (payment.providerPaymentRef !== null && payment.providerPaymentRef !== read.ref) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (read.status === 'captured') {
    // The one road to a capture, taken even for a capture nobody here asked for.
    return await captureSongHold(stx, {
      paymentId: payment.id,
      capturedMinor: read.capturedMinor,
    })
  }
  if (payment.state === 'held') {
    const gone = read.status === 'released' || read.status === 'failed'
    if (!gone) return accepted(null, { details: { state: 'held', changed: false } })
    return await releaseSongHold(stx, { paymentId: payment.id, reason: 'hold_expired' })
  }
  if (payment.state !== 'awaiting_guest') {
    return accepted(null, { details: { state: payment.state, changed: false } })
  }
  if (support === null) {
    return read.status === 'released'
      ? await releaseSongHold(stx, { paymentId: payment.id, reason: 'guest_withdrew' })
      : await songHoldUnknown(stx, { paymentId: payment.id, reason: 'guest_withdrew' })
  }
  if (read.status !== 'released' && (await captureStopped(stx, payment.id))) {
    return await songHoldUnknown(stx, { paymentId: payment.id, reason: 'paying_unavailable' })
  }
  if (
    read.status === 'held' &&
    read.heldMinor === payment.amountMinor &&
    read.amountMinor === payment.amountMinor &&
    read.currency === payment.currency
  ) {
    // The same-card rule (#747). The locks `lockSongPayment` took (the payment, then the night and
    // the request) already order two holds on one card reaching `held` together, so the first to
    // get here keeps the place and the second reads it. A null key never matches (a hold with no
    // key is judged by the session guard alone); a hash is compared and kept, never the key.
    const cardHash = read.cardKey === null ? null : cardHashOf(stx.venueId, read.cardKey)
    if (cardHash !== null && (await cardAlreadyStands(stx, request.id, payment.id, cardHash))) {
      // The shown `supporters` does not change: the refused second ask is not withdrawn, and the
      // order's count reads the payment's state, so there is nothing to recompute or write.
      return await songHoldUnknown(stx, { paymentId: payment.id, reason: 'same_card' })
    }
    if (cardHash !== null) {
      await stx.tx
        .update(songSupports)
        .set({ cardHash, ...stx.provenance })
        .where(
          and(eq(songSupports.songRequestId, request.id), eq(songSupports.paymentId, payment.id)),
        )
    }
    await stx.tx
      .update(payments)
      .set({
        state: 'held',
        formValues: null,
        captureBefore: read.captureBefore === null ? null : new Date(read.captureBefore),
        threeDsResult: read.threeDs,
        authorisationCode: read.authorisationCode,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    const moved = await moveToPaid(stx, payment, request, support)
    await stx.log({
      kind: 'song_request.money',
      songRequestId: request.id,
      paymentId: payment.id,
      fromState: 'awaiting_guest',
      toState: 'held',
      details: {
        amountMinor: payment.amountMinor ?? 0,
        currency: payment.currency,
        captureBefore: read.captureBefore,
        // This entry says the song changed block (D199), free to paid being the only way a guest's
        // money can move it. Where the hold found it played, the undo's own entry says it instead.
        ...(moved === null ? {} : { moved: true }),
      },
    })
    await stopHeldWhilePaused(stx, payment, payment)
    // Money now stands behind this song, and a waiting song's release time counts from the newest
    // of it (D199): this guest's own tap, so their money gets the whole window the venue set, even
    // on a song somebody else asked for free hours earlier. Then the set: a song that stands from
    // this moment goes to the DJ in this same transaction where there is room for it (D207). The
    // night is the one `lockSongPayment` already holds. A venue with no song settings runs no
    // requests at all, so there is neither a window nor a set.
    const settings = await readSongSettings(stx)
    if (settings !== null) {
      await restateStandingMoney(stx, moved ?? request, settings)
      await fillAwaitingSet(stx, night, settings)
    }
    return accepted(null, {
      details: { state: 'held', changed: true, captureBefore: read.captureBefore },
    })
  }
  if (read.status === 'released') {
    return await releaseSongHold(stx, { paymentId: payment.id, reason: 'card_not_completed' })
  }
  const now = (await stx.dbNow()).getTime()
  if (payment.sessionEndsAt !== null && now >= payment.sessionEndsAt.getTime()) {
    return await songHoldUnknown(stx, { paymentId: payment.id, reason: 'card_not_completed' })
  }
  return accepted(null, { details: { state: 'awaiting_guest', changed: false } })
}

/**
 * `songs.hold_unknown`: a hold that may still stand at the provider is handed to the release. The
 * payment is marked `cancelling`, which is a durable instruction to find it and let it go — the
 * request itself may still be waiting happily, and `songPaymentStep` would say `wait` forever
 * without this. `CANCELLING_FROM` says which states each reason may be handed from, and the reason
 * is what the release is later written with (`songReleaseReason` reads the payment's first).
 *
 * This is the only way a hold is given up without a reading, and `cancelling` is not a settled
 * state: nothing here says the money is back. The release says that, and only on a reading that
 * shows the hold gone.
 */
export async function songHoldUnknown(
  stx: ServiceTx,
  command: SongHoldUnknownRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request, support } = locked
  const reason: SongCancellingReason = command.reason ?? 'hold_unknown'
  const wanted =
    (reason === 'guest_withdrew' && support !== null) ||
    (reason === 'paying_unavailable' && !(await captureStopped(stx, payment.id)))
  if (wanted || !(CANCELLING_FROM[reason] as readonly string[]).includes(payment.state)) {
    return accepted(null, { details: { state: payment.state, changed: false } })
  }
  await stx.tx
    .update(payments)
    .set({
      state: 'cancelling',
      reason: reason satisfies SongMoneyReason,
      formValues: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
  await stx.log({
    kind: 'song_request.money',
    songRequestId: request.id,
    paymentId: payment.id,
    fromState: payment.state,
    toState: 'cancelling',
    reason,
    ...(await endingCause(stx, payment, 'cancelling', reason)),
    details: { amountMinor: payment.amountMinor ?? 0, currency: payment.currency },
  })
  return accepted(null, { details: { state: 'cancelling', changed: true, reason } })
}

/** What the worker says when the provider refused a hold over the address the guest left. */
export interface SongHoldEmailRefusedRequest {
  readonly paymentId: string
}

/**
 * `songs.hold_email_refused`: the provider refused this song request's hold because of the email
 * the guest left for the provider's own confirmation of the payment (#915; D189 point 1a). A guest
 * lost a request that would have gone through had they typed nothing, and nothing retries it, so
 * Restro's team is told — the venue is not, because the venue cannot act on a defect of ours.
 *
 * **It carries no address and no refusal detail, and cannot** (D189 point 8, absolute). The
 * provider's own words for this refusal quote the address back (#898 measured it), and the command
 * has no field for them: the worker sends the payment's id and nothing else, and the alert's
 * details are this venue's own prefixed ids. The words are fixed sentences that read none of it.
 *
 * One open per venue per service day: a burst of refusals is one signal to look at, not a queue.
 */
export async function songHoldEmailRefused(
  stx: ServiceTx,
  command: SongHoldEmailRefusedRequest,
): Promise<ServiceResult> {
  // The alert is the one row this command locks (`lock-order.ts`), so it is claimed before the
  // payment is read; the payment is only read, never written, and never locked here.
  stx.rows.claim('alert', [`${SONG_HOLD_EMAIL_REFUSED_KIND}:${stx.venueId}`])
  const [open] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, SONG_HOLD_EMAIL_REFUSED_KIND),
        eq(alerts.subjectId, stx.venueId),
        eq(alerts.serviceDate, stx.serviceDate),
        isNull(alerts.doneAt),
      ),
    )
    .for('update')
  const [payment] = await stx.tx
    .select({ id: payments.id, songRequestId: payments.songRequestId })
    .from(payments)
    .where(
      and(
        eq(payments.id, command.paymentId),
        eq(payments.venueId, stx.venueId),
        eq(payments.kind, 'song_request'),
      ),
    )
  if (payment === undefined || payment.songRequestId === null) return refuse('payment_missing')
  if (open !== undefined) return accepted(null, { details: { raised: false } })
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: SONG_HOLD_EMAIL_REFUSED_KIND,
    audience: 'restro',
    // The venue, so one stands open per venue per service day; the payment is named in the
    // details. Our own ids, and nothing of the guest (rule 3, D189 point 8).
    subjectId: stx.venueId,
    permission: null,
    details: { paymentId: payment.id, songRequestId: payment.songRequestId },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    paymentId: payment.id,
    songRequestId: payment.songRequestId,
    reason: SONG_HOLD_EMAIL_REFUSED_KIND,
    details: { alertId: id },
  })
  return accepted(null, { details: { raised: true } })
}

/** Which hold was to be let go and still is not, or was to be taken and still is not. */
export interface SongHoldStuckRequest {
  readonly paymentId: string
  /** The check could not read the guest's card form, or record what it read (#1294): only that is judged. */
  readonly unreadForm?: true | undefined
}

/**
 * `songs.hold_stuck`: the recovery goes on trying and this hold has not moved past its bound, as
 * `prepayment.stuck` is for a booking's. Restro's team is told which of the two it is:
 *
 * - `not_released` (#1233): it was to be let go, so a guest's money may be frozen for a song that is
 *   not being played to them. The check's own call (`unreadForm`, #1294) says it too, of a card form
 *   that is over and of which no reading could be recorded: a hold may stand behind it, and
 *   the team is told once, not again when the payment is to be let go;
 * - `not_taken` (#1261): the song was played, its money is due, and Restro has not recorded it taken.
 *   A capture may have landed all the same, where no read-back could say so. Not said where the team
 *   was already told that more was taken than was due (`captured_above_due`).
 *
 * **Once per payment for each**, a closed alert included, and neither hides the other. The payment
 * itself is not changed, and an alert stays open until a person closes it, the money taken or let go
 * since or not. Decided again here, under the locks: a hold that ended meanwhile, or one the DJ may
 * still play, raises nothing.
 */
export async function songHoldStuck(
  stx: ServiceTx,
  command: SongHoldStuckRequest,
): Promise<ServiceResult> {
  const locked = await lockSongPayment(stx, command.paymentId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { payment, request, support } = locked
  const nothing = accepted(null, { details: { state: payment.state, changed: false } })
  const now = await stx.dbNow()
  const notReleased = command.unreadForm
    ? cardFormOverdue(payment, now)
    : payment.state === 'cancelling' ||
      (payment.state === 'held' &&
        (support === null || songPaymentStep(request, support, now) === 'release'))
  const notTaken = !notReleased && !command.unreadForm && (await isTakeOverdue(stx, locked))
  const code = notReleased ? 'not_released' : notTaken ? 'not_taken' : null
  if (code === null || (await alertsAbout(stx, payment.id, code)).length > 0) return nothing
  // More was taken than was due, and the team knows: "not taken" would send them the wrong way.
  if (
    code === 'not_taken' &&
    (await alertsAbout(stx, payment.id, 'captured_above_due')).length > 0
  ) {
    return nothing
  }
  await raiseStuck(stx, payment, request.id, code)
  await logTeamTold(stx, { ...payment, songRequestId: request.id }, 'not_moving', code)
  return accepted(null, { details: { state: payment.state, changed: true } })
}

/**
 * Is this hold's money due, and still not taken `PAYMENT_STUCK_MS` after the worker could first ask
 * for it (`SONG_TAKE_AFTER_MS` after the mark, or the payment's own last change where that is later)?
 * The whole bound is measured again, on the database's clock with the night in hand: an undo and a
 * new mark since the recovery read the row start it over.
 */
async function isTakeOverdue(
  stx: ServiceTx,
  {
    payment,
    request,
    support,
  }: {
    readonly payment: typeof payments.$inferSelect
    readonly request: SongRequest
    readonly support: SongSupport | null
  },
): Promise<boolean> {
  if (payment.state !== 'held' || support === null || request.markedAt === null) return false
  const now = await clockNow(stx)
  if (songPaymentStep(request, support, now) !== 'capture') return false
  const dueAt = Math.max(
    request.markedAt.getTime() + SONG_TAKE_AFTER_MS,
    payment.updatedAt.getTime(),
  )
  return now.getTime() - dueAt >= PAYMENT_STUCK_MS
}

/** A second hold on a card that already holds one behind the same request (#747). */
const SAME_CARD: SongMoneyReason = 'same_card'

/** What is wrong with a song payment the team is told about, in the alert's `details`. */
type StuckCode = 'capture_not_due' | 'captured_above_due' | 'not_released' | 'not_taken'

/**
 * The team's alerts that said this of this payment, open or done. **By the code**, because one payment
 * can have more than one thing wrong with it, and an alert about the one must never hide the other.
 */
async function alertsAbout(stx: ServiceTx, paymentId: string, code: StuckCode) {
  return await stx.tx
    .select({ id: alerts.id, doneAt: alerts.doneAt })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, PAYMENT_STUCK_KIND),
        eq(alerts.subjectId, paymentId),
        sql`${alerts.details} ->> 'code' = ${code}`,
      ),
    )
}

/**
 * Tells Restro's team, once, that the provider moved a song guest's money where no play-mark
 * allows it — taken with nothing marked played (`capture_not_due`), or more than the play-mark
 * makes due (`captured_above_due`). The payment is left exactly where it was, so the recovery reads
 * it again on every pass: without this suppression that would be the same signal over and over, and
 * a line in the worker's log on each pass is not something anybody sees. One open alert per code.
 *
 * It is `payment_stuck`, the team's existing kind for a payment a person has to look at (#112),
 * rather than a kind of its own: nothing about this needs its own routing or its own words, and the
 * code in the details says which of the two happened.
 */
async function tellRestro(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  songRequestId: string,
  code: Exclude<StuckCode, 'not_released' | 'not_taken'>,
): Promise<void> {
  // On the payment first, whatever alert stands: written after the refusal, so it takes its own lock.
  await logChargeNotRecorded(stx, payment.id, code)
  if ((await alertsAbout(stx, payment.id, code)).some((row) => row.doneAt === null)) return
  await raiseStuck(stx, payment, songRequestId, code)
}

/** Writes the team's alert about one song payment. Our own ids and a code only, never an amount. */
async function raiseStuck(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  songRequestId: string,
  code: StuckCode,
): Promise<void> {
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_STUCK_KIND,
    audience: 'restro',
    subjectId: payment.id,
    permission: null,
    details: {
      paymentId: payment.id,
      songRequestId,
      state: payment.state,
      code,
      ...(await lastCallOf(stx, payment.id)),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    paymentId: payment.id,
    songRequestId,
    reason: PAYMENT_STUCK_KIND,
    details: { alertId: id, code },
  })
}

// ---------------------------------------------------------------------------------------------

/**
 * The sha-256 of a provider's card key, scoped to the venue so one card is never the same value in
 * two venues (#747). This is all that is ever stored of the key, and it never leaves the backend.
 */
function cardHashOf(venueId: string, cardKey: string): string {
  return createHash('sha256').update(`${venueId}\u0000${cardKey}`).digest('hex')
}

/**
 * True when another `song_supports` row of this request, not taken back, already has a hold that
 * stands (`SONG_STANDING_PAYMENT_STATES`) on the card with this hash. The asker's own
 * `song_supports` row is one of the rows compared. A hold that was let go no longer stands, so its
 * card is free to try again.
 */
async function cardAlreadyStands(
  stx: ServiceTx,
  requestId: string,
  paymentId: string,
  cardHash: string,
): Promise<boolean> {
  const rows = await stx.tx
    .select({ paymentId: songSupports.paymentId })
    .from(songSupports)
    .innerJoin(
      payments,
      and(eq(payments.tenantId, songSupports.tenantId), eq(payments.id, songSupports.paymentId)),
    )
    .where(
      and(
        eq(songSupports.tenantId, stx.tenantId),
        eq(songSupports.songRequestId, requestId),
        eq(songSupports.cardHash, cardHash),
        ne(songSupports.paymentId, paymentId),
        isNull(songSupports.withdrawnAt),
        inArray(payments.state, [...SONG_STANDING_PAYMENT_STATES]),
      ),
    )
    .limit(1)
  return rows.length > 0
}

/**
 * Locks the payment, then its request's night, then its request, in the fixed order
 * (`lock-order.ts`: a payment ranks before the rows it is for, as a prepayment's does), and reads
 * the guest's own row with them: null where no row names the payment, because its guest asked again
 * over it (`paymentBehind`, #1233). The night is handed on, so a command that then fills the DJ's set
 * uses the row it already holds.
 */
async function lockSongPayment(
  stx: ServiceTx,
  paymentId: string,
): Promise<
  | {
      readonly payment: typeof payments.$inferSelect
      readonly night: SongNight
      readonly request: SongRequest
      readonly support: SongSupport | null
    }
  | { readonly refusal: 'payment_missing' | 'request_missing' }
> {
  // The team's alert about this payment, claimed before the payment itself because `alert` ranks
  // first (`lock-order.ts`). The capture's refusal and `songHoldStuck` read it; claiming it here is
  // what lets them, since a nested command cannot claim a row the outer one has already locked past.
  stx.rows.claim('alert', [`${PAYMENT_STUCK_KIND}:${paymentId}`])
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
  return { payment, night: locked.night, request: locked.request, support: support ?? null }
}

/**
 * Writes a song payment's final state, as the paying side settles one, and clears the address this
 * guest left for the provider's own payment confirmation (D189 point 8b).
 *
 * **The hold's end is the last moment anything of Restro's needs that address**, whichever way the
 * hold ends: the provider has it on its own payment from the `createHold` call onwards, so a copy
 * of ours after this point serves nothing. Every ending comes through here — the capture, the
 * release and the two of an account the venue removed Restro from (D213) — so a hold that ended hours before the night's sweep does not keep it until morning, and
 * the sweep still clears whatever ended some other way (`door.ts`).
 *
 * Clearing our copy does **not** stop the provider emailing, and is not meant to: the address is on
 * the payment at the provider (D189 point 8b, and point 9's refund question is about the provider's
 * behaviour, not ours).
 */
async function settleSongPayment(
  stx: ServiceTx,
  paymentId: string,
  state: 'captured' | 'released' | 'not_charged' | 'outcome_unknown',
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
  await stx.tx
    .update(songSupports)
    .set({ receiptEmail: null, ...stx.provenance })
    .where(
      and(
        eq(songSupports.tenantId, stx.tenantId),
        eq(songSupports.paymentId, paymentId),
        isNotNull(songSupports.receiptEmail),
      ),
    )
}
