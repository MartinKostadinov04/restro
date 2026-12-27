// One guest's hold on a song request, at the provider (#523; D163, D125, D126, D127): the
// worker's half of `core/service/songs/money.ts`. A song's payment has no table, no sitting and no
// POS step, so it never enters the bill's route (`./payments.ts`): the payment jobs hand it here,
// exactly as they hand a booking's prepayment to `./prepayments.ts`.
//
//   priced          make the hold (`createHold`) → `songs.hold_created`: the card form waits
//   awaiting_guest  the check reads the provider (`readPayment`) → `songs.hold_checked`: held, let
//                   go where the provider dropped it, or `cancelling` once the form's ten minutes
//                   ran out (#1213). A declined card waits for another until then
//   held            `songPaymentStep` decides, and nothing else does: a request marked played whose
//                   undo window has closed is captured, some seconds after it closed and only once
//                   `songs.hold_due` has said, with the night in hand, that no undo of the mark can
//                   be accepted any more (#1241); everything else - the DJ's refusal, the
//                   ninety minutes, the night's sweep, a withdrawal - is released. A hold that is
//                   neither yet is read back before the provider's own authorisation deadline
//                   (`songHoldReconcileDue`), so a hold the provider has dropped is never left
//                   standing in Restro's record as money still frozen
//   cancelling      a payment that holds a card, or still could - the hold call went unanswered, a
//                   capture was refused with the hold still standing, or the card form ran out with
//                   the provider's payment still open: found (`findByPaymentId`), cancelled there,
//                   and released on the provider's word that it is. `failed` is not that word: a
//                   declined payment still takes another card (#1213)
//
// **A payment no `song_supports` row names is money nobody wants** (#1233): its guest took their ask
// back and asked again, and their row names the new payment. It is let go from whatever state it is
// in: at the card form it is given up without waiting for the form's end, and it is never taken.
//
// **While paying is stopped nothing is captured** (#1290, D214): a payment open then is recorded as
// never to be charged and let go, whether or not the song was played, and paying's return changes
// nothing for it.
//
// **Whether the DJ's minute is over is read off the database's clock**, never this worker's own, which
// may run ahead of it (#1241).
//
// **A hold is asked about at the account it was made at** (#1287), which the payment keeps, whatever
// account the venue has by now; `accountToAsk` says which, and whether "not found" there proves that
// nothing is held.
//
// **Every guest is captured on their own** (decision log row 1.10a): one payment row, one job,
// one `payment_steps` trail, one Log entry. Nothing here promises one atomic capture across the
// guests of a request; two of them can end differently and both endings are written down.
//
// **A release is a release and never a refund** (row 1.18). This module never calls `refundLine`
// and never writes a refund row: it releases, and the Log says `released`.
//
// Every provider call is recorded before and after (`payment.step`, D127 3.9) under a key that is
// the same on every retry, so a call that landed is never made twice. A refused or unanswered
// capture or release is read back before anything is settled, a reading that says the money was
// taken goes through the one guarded capture, and a payment still open after its release was refused
// or went unanswered is asked again under a new key until it is gone. This module must not import
// `./payments.ts` (it imports this one): what it needs from there comes in as a `SongHoldKit`.

import {
  type Currency,
  isAccountRefusal,
  PaymentIdSchema,
  type PaymentJob,
  type PaymentProvider,
  type ProviderPayment,
  type ProviderRef,
  providerRef,
} from '@restro/core'
import {
  MARK_UNDO_MS,
  type PAYMENT_STEP_NAMES,
  SONG_FORM_MS,
  type SongCancellingReason,
  type SongMoneyReason,
  songHoldReconcileAt,
  songPaymentOf,
  songPaymentStep,
  songReleaseReason,
} from '@restro/core/service'
import { type DbPool, payments, songRequests, songSupports, venues, withTenant } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import type { Logger } from '../logger'
import { refusalFields } from '../payments/refusal-log'
import { accountToAsk, accountUnrecorded, callIdOf, type StepRecorded } from './payment-account'

/** How many steps one prepare run takes at most (a hold, a check's hand-over, a capture). */
const PREPARE_STEPS = 6

type StepName = (typeof PAYMENT_STEP_NAMES)[number]
type StepOutcome = 'attempting' | 'done' | 'refused' | 'unknown'

/** What a worker command answered: where the payment stands, or the refusal's code. */
export interface SongHoldApplied {
  readonly state: string | null
  readonly code: string | null
  readonly details: Readonly<Record<string, unknown>>
}

/** The venue's account with its provider. */
export interface SongHoldAccount {
  readonly providerKind: string
  readonly accountRef: string | null
  readonly state: string
  readonly payingPausedAt: Date | null
  readonly checks: unknown
}

/**
 * What the payment jobs lend this route (`./payments.ts`): their command runner, step recorder,
 * keys, provider (behind the account's breaker) and queue, each bound to the job's payment. A
 * failure that concluded nothing throws the jobs' own retry error from these.
 */
export interface SongHoldKit {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  readonly target: PaymentJob
  apply(command: Record<string, unknown> & { readonly type: string }): Promise<SongHoldApplied>
  recordStep(
    step: StepName,
    idempotencyKey: string,
    /** The account a hold is asked at, for `createHold` only (#1287). */
    providerAccountRef?: string,
  ): (
    outcome: StepOutcome,
    answer?: string | null,
    /** The provider's own id of the call, where it answered it (`callIdOf`, #1290). */
    requestId?: string | null,
  ) => Promise<StepRecorded>
  latestStep(
    step: StepName,
  ): Promise<{ readonly outcome: string; readonly answer: string | null } | null>
  providerKey(step: 'capture' | 'release'): Promise<string>
  provider(kind: string): PaymentProvider
  /** The provider with no breaker, for an account that is not the venue's any more (#1287). */
  unwatchedProvider(kind: string): PaymentProvider
  account(): Promise<SongHoldAccount | null>
  /** Whether Restro was removed from the account this payment was asked at (D213). */
  accountGone(payment: {
    readonly providerKind: string
    readonly providerAccountRef: string | null
  }): Promise<boolean>
  /** Whether a capture of this payment has no definite answer: the money may be taken (D213). */
  captureUnanswered(): Promise<boolean>
  /** Whether Restro will never charge this payment (core's `payment.stop_capture`, #1290). */
  captureStopped(): Promise<boolean>
  /**
   * Gives an earlier capture with no answer one, for a hold that is never to be taken: read, and
   * released where it still stands (#1290). The reading comes back where the money was taken.
   */
  answerUnanswered(
    asked: { readonly provider: PaymentProvider; readonly accountRef: ProviderRef },
    paymentRef: ProviderRef,
  ): Promise<ProviderPayment | null>
  currency(code: string): Currency
  queuePrepare(afterSeconds?: number): Promise<void>
  queueCheck(afterMs: number): Promise<void>
  /** Thrown when a step concluded nothing: the job is tried again. */
  retry(message: string): Error
}

/** Where the hold stands after a run, or that its payment is gone. */
export type SongHoldRunOutcome =
  | { readonly kind: 'at'; readonly state: string }
  | { readonly kind: 'missing' }

/**
 * The payment, the request it belongs to and the guest's own row, or null for a payment whose guest
 * asked again over it (#1233): their row names the newer one, and never this one again. `readAt` is
 * the database's clock.
 */
async function read(kit: SongHoldKit) {
  return withTenant(kit.pool, kit.target.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, kit.target.paymentId), eq(payments.venueId, kit.target.venueId)))
    const payment = row === undefined ? null : songPaymentOf(row)
    if (payment === null) return null
    const [request] = await tx
      .select()
      .from(songRequests)
      .where(eq(songRequests.id, payment.songRequestId))
    if (request === undefined) return null
    const [support = null] = await tx
      .select()
      .from(songSupports)
      .where(
        and(
          eq(songSupports.songRequestId, payment.songRequestId),
          eq(songSupports.paymentId, payment.id),
        ),
      )
    const [clock] = await tx
      .select({ now: sql`clock_timestamp()`.mapWith(payments.updatedAt) })
      .from(sql`(select 1) as one`)
    if (clock === undefined) throw new Error('the database gave no time')
    return { payment, request, support, readAt: clock.now }
  })
}

type Read = NonNullable<Awaited<ReturnType<typeof read>>>
/** A payment its guest's row still names. */
type NamedRead = Read & { readonly support: NonNullable<Read['support']> }

const isNamed = (found: Read): found is NamedRead => found.support !== null

/** What is to happen to a standing hold now. One nobody's row names is let go. */
const stepOf = ({ request, support, readAt }: Read) =>
  support === null ? 'release' : songPaymentStep(request, support, readAt)

/**
 * After a refused capture: a hold that no longer stands. Never asked of a release: a declined
 * payment reads `failed` too, and still takes another card (#1213).
 */
function isOver(payment: ProviderPayment): boolean {
  return payment.status === 'released' || payment.status === 'failed'
}

/** Why a refused hold ends before it began. */
function holdRefusalReason(code: string | null): SongMoneyReason {
  return isAccountRefusal(code) ? 'paying_unavailable' : 'hold_refused'
}

/** The reading a check records, restated field by field (as `payment.check` does). */
function readingOf(read: ProviderPayment) {
  return {
    ref: read.ref.provider,
    status: read.status,
    needsGuestAction: read.needsGuestAction,
    currency: read.currency,
    amountMinor: read.amountMinor,
    heldMinor: read.heldMinor,
    capturedMinor: read.capturedMinor,
    captureBefore: read.captureBefore,
    threeDs: read.threeDs,
    authorisationCode: read.authorisationCode,
    cardKey: read.cardKey,
  }
}

/** The hold's description, as the guest's bank may show it: the venue's name. */
async function descriptionOf(kit: SongHoldKit): Promise<string> {
  const [row] = await withTenant(kit.pool, kit.target.tenantId, (tx) =>
    tx.select({ name: venues.name }).from(venues).where(eq(venues.id, kit.target.venueId)),
  )
  const name = row?.name?.trim() ?? ''
  return (name === '' ? 'Restro' : name).slice(0, 200)
}

/** The reason this hold's release is written with (`songReleaseReason`, with the state's floor). */
function releaseReason(found: Read): SongMoneyReason {
  const { payment, request, support } = found
  // A hold ending for the provider's sake alone, on a request that is still open: the only honest
  // floor is the night, and the night's sweep is what reaches those.
  return songReleaseReason(payment, request, support, 'night_ended')
}

/** Records that this guest's money was taken, as the provider answered or reads it. */
async function recordTaken(kit: SongHoldKit, paymentId: string, capturedMinor: number) {
  // The one road to a capture may refuse the write: money moved that no play-mark justifies, or an
  // amount above what the guest agreed to. It is never written down as if it were right (#521), and
  // the command itself tells Restro's team once (`tellRestro` in `core/service/songs/money.ts`).
  // Nothing is logged here on top of that: the payment stays where it is, so every recovery pass
  // comes back through here, and a line on each pass is noise rather than a signal.
  return await kit.apply({ type: 'songs.capture_hold', paymentId, capturedMinor })
}

/**
 * `priced`: the hold, asked for once (D127 3.15).
 *
 * This is the one call that carries the address a guest may have left for the provider's own
 * confirmation of the payment (#883, D189 point 2): it is read off their `song_supports` row, which
 * is where their tap put it, and passed as plain data on the request. The provider package is told
 * an address and nothing about songs. It is never logged (D189 point 8), and the hold's own ending
 * clears it.
 */
async function hold(kit: SongHoldKit, { payment, support }: NamedRead): Promise<void> {
  const letGo = (reason: SongMoneyReason) =>
    kit.apply({ type: 'songs.release_hold', paymentId: payment.id, reason })
  // Read before the account and the amount are: whatever they say now, a hold an earlier call may
  // have made is not written released before the provider was asked for it (#1261).
  const earlier = await kit.latestStep('createHold')
  if (earlier !== null) {
    // A refusal ends as it did; any other earlier call may have made a hold, so it is marked
    // `cancelling` and the release finds it and lets it go.
    if (earlier.outcome === 'refused') await letGo(holdRefusalReason(earlier.answer))
    else await kit.apply({ type: 'songs.hold_unknown', paymentId: payment.id })
    return
  }
  const account = await kit.account()
  if (
    account === null ||
    account.accountRef === null ||
    account.providerKind !== payment.providerKind ||
    account.state !== 'connected' ||
    account.payingPausedAt !== null ||
    // Never to be charged (#1290): no card is asked for either.
    (await kit.captureStopped())
  ) {
    await letGo('paying_unavailable')
    return
  }
  const amountMinor = payment.amountMinor
  if (amountMinor === null || amountMinor <= 0) {
    await letGo('hold_refused')
    return
  }
  const provider = kit.provider(payment.providerKind)
  const idempotencyKey = `${payment.id}:hold`
  const step = kit.recordStep('createHold', idempotencyKey, account.accountRef)
  await step('attempting')
  let outcome: Awaited<ReturnType<PaymentProvider['createHold']>>
  try {
    outcome = await provider.createHold({
      paymentId: PaymentIdSchema.parse(payment.id),
      accountRef: providerRef(account.accountRef),
      amountMinor,
      currency: kit.currency(payment.currency),
      idempotencyKey,
      description: await descriptionOf(kit),
      // Left out entirely where he left no address: the field is absent, never null or empty.
      ...(support.receiptEmail === null ? {} : { receiptEmail: support.receiptEmail }),
    })
  } catch (error) {
    kit.log.warn({ paymentId: payment.id, err: error }, 'a song request’s hold could not be made')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'unknown') {
    await step('unknown', outcome.reason === 'threw' ? 'threw' : 'unknown', callIdOf(outcome))
    await kit.apply({ type: 'songs.hold_unknown', paymentId: payment.id })
    return
  }
  if (outcome.kind === 'refused') {
    kit.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to make a song request’s hold',
    )
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    // The one refusal that says the provider would not take a field of our request: for this call
    // that field is the address the guest left (#915; D189 point 1a). It should not happen - no
    // address Restro's own boundary accepts was refused when the provider's sandbox was measured
    // (#898) - so one occurrence means something changed that cannot be seen from here: the
    // provider's check, our own schema, or the provider itself. Which one is for the reader of the
    // alert to find out, and nothing else here can tell Restro's team that there is anything to
    // look at. Raised before the release, because the release is retried by itself
    // (`earlier`) and this is not. No other code raises it: a `not_supported`, a `capture_refused`
    // or a card decline are not this.
    //
    // The command takes the payment's id and nothing else. The refusal's `detail` - the provider's
    // own words, which for this refusal quote the address back - is read nowhere in this module,
    // and neither it nor the address can reach the alert or its text (D189 point 8, absolute).
    if (outcome.refusal.code === 'request_invalid') {
      await kit.apply({ type: 'songs.hold_email_refused', paymentId: payment.id })
    }
    await letGo(holdRefusalReason(outcome.refusal.code))
    return
  }
  await step('done', null, callIdOf(outcome))
  const made = await kit.apply({
    type: 'songs.hold_created',
    paymentId: payment.id,
    providerPaymentRef: outcome.result.paymentRef.provider,
    formValues: { ...outcome.result.form },
  })
  // The card form's own deadline: the guest's return comes sooner, and the check that follows it
  // lets a hold nobody completed go.
  if (made.state === 'awaiting_guest') await kit.queueCheck(SONG_FORM_MS)
}

/** A hold that will never be taken because paying is stopped: the release lets it go (#1290). */
async function giveUp(kit: SongHoldKit, paymentId: string): Promise<void> {
  await kit.apply({
    type: 'songs.hold_unknown',
    paymentId,
    reason: 'paying_unavailable' satisfies SongCancellingReason,
  })
}

/**
 * `held`, taken: the amount the play-mark makes due, never above what the card holds. A capture
 * refused with the hold still standing gives the hold up: the song played, the venue lost the sale,
 * and nothing was taken (D163's generous floor, read the other way around). It is given
 * up and not settled - the payment is marked `cancelling`, and the release writes `released` only
 * once the provider has let the hold go: its own answer to the release call, or a reading that
 * shows the hold gone. Writing `released` here would say the card is free while it stays frozen
 * for the provider's whole authorisation lifetime, which is the one thing this file must never do.
 *
 * A hold Restro will never take (core's `payment.stop_capture`, #1290) is given up the same way,
 * with no call to take it. So is one that falls due while paying is stopped: that is recorded first.
 * Where an earlier call to take it has no answer, that is answered before anything is recorded, as
 * for a table's payment: money that was taken is recorded as taken, and a hold that still stands is
 * released at the provider. Until the provider says one or the other nothing is written down.
 */
async function capture(kit: SongHoldKit, found: NamedRead): Promise<void> {
  const { payment, support } = found
  const asked = await accountToAsk(kit, payment)
  if (asked.kind !== 'ask') {
    throw kit.retry('there is no account to take a song request’s hold at')
  }
  // The whole of this guest's hold: it stood for one order, and that order's mark is what makes
  // it due (D203).
  const amountMinor = support.amountMinor
  if (payment.providerPaymentRef === null || amountMinor <= 0) {
    throw kit.retry('a song request’s hold has nothing to take')
  }
  const { provider, accountRef } = asked
  const paymentRef = providerRef(payment.providerPaymentRef)
  const idempotencyKey = await kit.providerKey('capture')
  const step = kit.recordStep('capture', idempotencyKey)
  const attempt = await step('attempting')
  if (attempt === 'paying_stopped') {
    const stopCapture = () =>
      kit.apply({ type: 'payment.stop_capture', paymentId: payment.id, reason: 'paying_paused' })
    let stopped = await stopCapture()
    if (stopped.code === 'capture_unanswered') {
      const taken = await kit.answerUnanswered(asked, paymentRef)
      if (taken !== null) {
        await recordTaken(kit, payment.id, taken.capturedMinor)
        return
      }
      stopped = await stopCapture()
    }
    if (stopped.code !== null) {
      throw kit.retry('a song request’s hold could not be recorded as never to be taken')
    }
  }
  if (attempt !== 'recorded') {
    await giveUp(kit, payment.id)
    return
  }
  let outcome: Awaited<ReturnType<PaymentProvider['capture']>>
  try {
    outcome = await provider.capture({ accountRef, paymentRef, amountMinor, idempotencyKey })
  } catch (error) {
    kit.log.warn({ paymentId: payment.id, err: error }, 'a song request’s capture threw')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'done') {
    await step('done', null, callIdOf(outcome))
    await recordTaken(kit, payment.id, outcome.result.capturedMinor)
    return
  }
  // Refused or unanswered: the provider is read before anything is settled, since an earlier call
  // of ours may have landed with its answer lost.
  const refusal = outcome.kind === 'refused' ? outcome.refusal.code : null
  if (outcome.kind === 'refused' && refusal !== 'already_captured') {
    kit.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider answered a song request’s capture with a refusal; the payment is read back next',
    )
  }
  const reading = await provider.readPayment(accountRef, paymentRef)
  const landed = reading.complete && reading.value.status === 'captured'
  const gone = reading.complete && isOver(reading.value)
  const held = reading.complete && reading.value.status === 'held'
  // Nothing said no and the hold stands: asked again with a new key (`not_landed`).
  const again = held && (refusal === null || NOT_A_NO.includes(refusal))
  if (refusal !== null && !again) await step('refused', refusal, callIdOf(outcome))
  else
    await step(
      'unknown',
      landed ? 'landed' : gone ? 'gone' : held ? 'not_landed' : 'unknown',
      callIdOf(outcome),
    )
  if (landed && reading.complete) {
    await recordTaken(kit, payment.id, reading.value.capturedMinor)
    return
  }
  if (gone) {
    // The provider holds nothing any more: the money was never taken, so it is a release.
    await kit.apply({
      type: 'songs.release_hold',
      paymentId: payment.id,
      reason: 'hold_expired' satisfies SongMoneyReason,
    })
    return
  }
  if (held && !again) {
    // Given up, not settled: the prepare loop reads `cancelling` next and runs the release, which
    // asks the provider and settles only on an answer or a reading that shows the hold gone.
    await kit.apply({
      type: 'songs.hold_unknown',
      paymentId: payment.id,
      reason: 'capture_refused' satisfies SongCancellingReason,
    })
    return
  }
  throw kit.retry('a song request’s capture has an unknown outcome')
}

/**
 * Refusals of a capture that say nothing about whether the money can be taken: our key was used
 * with another request, or the payment is taken already. The reading answers instead.
 */
const NOT_A_NO: readonly string[] = ['key_reused', 'already_captured']

/**
 * Ends a payment whose account the venue removed Restro from (D213): the command judges it again
 * under its locks. False where nothing was written, and the hold's own step then goes on as before,
 * so a payment that can't end this way stays open and visible.
 */
async function endAtRemovedAccount(kit: SongHoldKit, { payment }: Read): Promise<boolean> {
  if (payment.settledAt !== null) return false
  if (!(await kit.accountGone(payment)) && !(await accountUnrecorded(kit, payment))) return false
  const ended = await kit.apply({ type: 'songs.account_gone', paymentId: payment.id })
  return ended.code === null && ended.details.changed === true
}

/** Lets the hold go at the provider, then records the release. */
async function release(kit: SongHoldKit, found: Read): Promise<void> {
  const { payment } = found
  const reason = releaseReason(found)
  const settle = () => kit.apply({ type: 'songs.release_hold', paymentId: payment.id, reason })
  /**
   * Records what a reading shows: taken (a capture of ours that landed, or the venue's own in its
   * dashboard), or let go. False where a card is held or still could be, a declined payment
   * (`failed`) included: only `released` proves the provider takes no card for it any more (#1213).
   */
  const ended = async (reading: ProviderPayment): Promise<boolean> => {
    if (reading.status === 'captured') await recordTaken(kit, payment.id, reading.capturedMinor)
    else if (reading.status === 'released') await settle()
    else return false
    return true
  }
  const asked = await accountToAsk(kit, payment)
  if (asked.kind === 'never_asked') {
    // No call was ever made, so nothing is held: the release is only a record.
    await settle()
    return
  }
  if (asked.kind === 'none') {
    throw kit.retry('there is no account to ask about a song request’s hold that may stand')
  }
  const { provider, accountRef } = asked
  /** The account has no such payment: nothing is held, where that account's word proves it (#1287). */
  const notFound = async () => {
    if (!asked.notFoundIsProof) {
      throw kit.retry('a song request’s hold may stand at an account that is not known')
    }
    if (await kit.captureUnanswered()) {
      throw kit.retry('a song request may have been paid for, and the provider shows no hold')
    }
    await settle()
  }
  let paymentRef = payment.providerPaymentRef
  if (paymentRef === null) {
    // The hold's call may have reached the provider: ask (D127 3.9).
    const find = kit.recordStep('findByPaymentId', `${payment.id}:find`)
    await find('attempting')
    const found_ = await provider.findByPaymentId(accountRef, PaymentIdSchema.parse(payment.id))
    if (!found_.complete) {
      await find('unknown', 'incomplete', callIdOf(found_))
      throw kit.retry('the provider could not say whether a song request’s hold was made')
    }
    await find('done', found_.value === null ? 'none' : 'found', callIdOf(found_))
    if (found_.value === null) {
      await notFound()
      return
    }
    if (await ended(found_.value)) return
    paymentRef = found_.value.ref.provider
  }
  // Refused for Restro's access, it waits: Restro's team is told once, after 30 minutes (#1290).
  const tellReleaseWaits = (requestId: string | null) =>
    kit.apply({
      type: 'payment.access_waiting',
      paymentId: payment.id,
      step: 'release',
      requestId,
    })
  // A release the provider refused is read back first (the recovery does it every 10 minutes).
  // Where the payment is still open it is asked again under a new key (`not_landed`), until it lands
  // or the provider drops the payment: a guest's money must not stay held.
  const lastRelease = await kit.latestStep('release')
  if (lastRelease?.outcome === 'refused' && lastRelease.answer !== 'not_found') {
    const reading = await provider.readPayment(accountRef, providerRef(paymentRef))
    if (!reading.complete) {
      if (isAccountRefusal(lastRelease.answer)) await tellReleaseWaits(null)
      throw kit.retry('the refused song hold could not be read back')
    }
    if (await ended(reading.value)) return
    await kit.recordStep('release', await kit.providerKey('release'))('unknown', 'not_landed')
  }
  const idempotencyKey = await kit.providerKey('release')
  const step = kit.recordStep('release', idempotencyKey)
  await step('attempting')
  let outcome: Awaited<ReturnType<PaymentProvider['release']>>
  try {
    outcome = await provider.release({
      accountRef,
      paymentRef: providerRef(paymentRef),
      idempotencyKey,
    })
  } catch (error) {
    kit.log.warn(
      { paymentId: payment.id, err: error },
      'a song request’s hold could not be released',
    )
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'done') {
    await step('done', null, callIdOf(outcome))
    await settle()
    return
  }
  if (outcome.kind === 'refused' && outcome.refusal.code === 'not_found') {
    await step('refused', 'not_found', callIdOf(outcome))
    await notFound()
    return
  }
  // Unknown or refused: read back. Gone or taken is done; still open is tried again with a new
  // key, at once (unknown) or by the recovery (refused). A pending release is never recorded as
  // money already back.
  const reading = await provider.readPayment(accountRef, providerRef(paymentRef))
  const gone = reading.complete && reading.value.status === 'released'
  if (outcome.kind === 'refused') {
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    if (reading.complete && (await ended(reading.value))) return
    kit.log.error(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to release a song request’s hold that Restro let go',
    )
    if (isAccountRefusal(outcome.refusal.code)) {
      await tellReleaseWaits(outcome.refusal.trace?.requestId ?? null)
    }
    return
  }
  // Held, declined or never touched, the cancel did not land. The provider keeps a server error under
  // its key and answers it again, so asking under the same one would never cancel it.
  const still = reading.complete && !gone && reading.value.status !== 'captured'
  await step('unknown', gone ? 'landed' : still ? 'not_landed' : 'unknown', callIdOf(outcome))
  if (reading.complete && (await ended(reading.value))) return
  throw kit.retry('a song request’s release has an unknown outcome')
}

/**
 * The last look before the money is asked for (`songs.hold_due`, #1241): due now, due in so many
 * milliseconds, or, null, not to be taken after all. A night another command holds is asked again.
 */
async function dueIn(kit: SongHoldKit, paymentId: string): Promise<number | null> {
  const { code, details } = await kit.apply({ type: 'songs.hold_due', paymentId })
  if (code !== null) {
    throw kit.retry('a song request’s money could not be looked at before it is taken')
  }
  if (details.due === true) return 0
  return typeof details.leftMs === 'number' ? details.leftMs : null
}

/**
 * A held hold: what the request says now (`songPaymentStep`, the one function that decides). A hold
 * that waits is queued for the moment it can move - the end of the DJ's undo window and then the
 * seconds after it, or the provider's own authorisation deadline, whichever comes first.
 */
async function decide(kit: SongHoldKit, found: Read): Promise<'next' | 'wait'> {
  const { payment, request, readAt } = found
  const next = stepOf(found)
  if (next === 'release') {
    await release(kit, found)
    return 'next'
  }
  // The undo window, where the DJ has just marked it played, and the seconds after it.
  let leftMs: number | null = null
  if (next === 'capture' && isNamed(found)) {
    leftMs = await dueIn(kit, payment.id)
    if (leftMs === 0) await capture(kit, found)
    // Taken, or the mark is gone since it was read: read again.
    if (leftMs === 0 || leftMs === null) return 'next'
  } else if (request.status === 'played' && request.markedAt !== null) {
    leftMs = request.markedAt.getTime() + MARK_UNDO_MS - readAt.getTime()
  }
  if (leftMs !== null) await kit.queuePrepare(Math.max(1, Math.ceil(leftMs / 1000)))
  // The provider's deadline, whatever the DJ does: the hold is read back before it runs out.
  const reconcileAt = songHoldReconcileAt(payment)
  if (reconcileAt !== null) {
    await kit.queueCheck(Math.max(0, reconcileAt.getTime() - kit.now().getTime()))
  }
  return 'wait'
}

/**
 * Never to be charged (#1290): its card is let go now, whether or not its song was played. One its
 * request lets go anyway keeps the reason the request gives.
 */
async function isGivenUp(kit: SongHoldKit, found: Read): Promise<boolean> {
  const { state } = found.payment
  if (state !== 'awaiting_guest' && (state !== 'held' || stepOf(found) === 'release')) return false
  return kit.captureStopped()
}

/**
 * `payment-prepare` for a song request's hold: moves it as far as it goes without the guest. Throws
 * the kit's retry error when a step concluded nothing.
 */
export async function prepareSongHold(kit: SongHoldKit): Promise<SongHoldRunOutcome> {
  let last: string | null = null
  for (let steps = 0; steps < PREPARE_STEPS; steps += 1) {
    const found = await read(kit)
    if (found === null) return { kind: 'missing' }
    const { payment, request, support } = found
    const ask = support === null ? 'asked over' : String(support.withdrawnAt)
    const where = `${payment.state}:${payment.reason}:${request.status}:${ask}`
    if (where === last) return { kind: 'at', state: payment.state }
    last = where
    if (await endAtRemovedAccount(kit, found)) continue
    if (!isNamed(found) && (payment.state === 'priced' || payment.state === 'awaiting_guest')) {
      // Given up first, whether or not a hold was ever made: the release then finds out and ends it.
      await kit.apply({
        type: 'songs.hold_unknown',
        paymentId: payment.id,
        reason: 'guest_withdrew' satisfies SongCancellingReason,
      })
    } else if (payment.state === 'priced' && isNamed(found)) await hold(kit, found)
    else if (await isGivenUp(kit, found)) await giveUp(kit, payment.id)
    else if (payment.state === 'cancelling') await release(kit, found)
    else if (payment.state === 'held') {
      if ((await decide(kit, found)) === 'wait') return { kind: 'at', state: payment.state }
    } else return { kind: 'at', state: payment.state }
  }
  const found = await read(kit)
  return found === null ? { kind: 'missing' } : { kind: 'at', state: found.payment.state }
}

/**
 * `payment-check` for a song request's hold: reads the provider while the guest is at the card
 * form, and a held one's hold before the provider's authorisation deadline (`songs.hold_checked`);
 * hands anything with a next step to the prepare job.
 */
export async function checkSongHold(kit: SongHoldKit): Promise<SongHoldRunOutcome> {
  const found = await read(kit)
  if (found === null) return { kind: 'missing' }
  const { payment, request } = found
  if (await endAtRemovedAccount(kit, found)) {
    const after = await read(kit)
    return after === null ? { kind: 'missing' } : { kind: 'at', state: after.payment.state }
  }
  if (payment.state === 'priced' || payment.state === 'cancelling') {
    await kit.queuePrepare()
    return { kind: 'at', state: payment.state }
  }
  const reading =
    (payment.state === 'awaiting_guest' || payment.state === 'held') &&
    payment.providerPaymentRef !== null
  if (!reading || payment.providerPaymentRef === null) return { kind: 'at', state: payment.state }
  const asked = await accountToAsk(kit, payment)
  if (asked.kind !== 'ask') {
    throw kit.retry('there is no account to read a song request’s hold at')
  }
  const read_ = await asked.provider.readPayment(
    asked.accountRef,
    providerRef(payment.providerPaymentRef),
  )
  if (!read_.complete) throw kit.retry('a song request’s payment could not be read')
  // The same-card rule's silent case (#747): a hold the rule would judge, with no card key to judge
  // it by. It is silent when the provider key has Payment Methods Read, because every key is then
  // filled, and it speaks exactly when that permission is missing: a misconfiguration detector that
  // costs nothing in the healthy case. Do not delete it as noise. Ids only: no card data, no
  // fingerprint, no hash of one.
  if (
    isNamed(found) &&
    payment.state === 'awaiting_guest' &&
    read_.value.status === 'held' &&
    read_.value.cardKey === null
  ) {
    kit.log.warn(
      { paymentId: payment.id, songRequestId: request.id },
      'a song hold carries no card key, so the same-card rule could not judge it',
    )
  }
  const checked = await kit.apply({
    type: 'songs.hold_checked',
    paymentId: payment.id,
    reading: readingOf(read_.value),
  })
  const state = checked.state ?? payment.state
  if (state === 'cancelling') {
    await kit.queuePrepare()
  } else if (state === 'held' && (stepOf(found) !== 'wait' || (await kit.captureStopped()))) {
    await kit.queuePrepare()
  } else if (checked.state === 'awaiting_guest' && payment.sessionEndsAt !== null) {
    // Never after a refusal: past the form's end it would ask the provider again every second. The
    // recovery comes back to it.
    await kit.queueCheck(payment.sessionEndsAt.getTime() - kit.now().getTime())
  }
  return { kind: 'at', state }
}
