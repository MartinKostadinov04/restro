// A booking's prepayment at the provider (#582; spec #322, Implementation Decisions 4; D136): the
// worker's half of `core/service/reservations/prepayment.ts`. It has no table, no sitting and no POS
// step, so it never enters the bill's route (`./payments.ts`): the payment jobs hand it here.
//
//   priced          make the hold (`createHold`) → `prepayment.hold_created`: the card form waits
//   awaiting_guest  the check reads the provider (`readPayment`) → `prepayment.check`: held, let go
//                   when the provider dropped it, `cancelling` once the form's time is over
//   held            the commands' order decides (`prepaymentNextStep`): confirmed → `capture`, then
//                   `prepayment.captured`; declined, cancelled, deleted before that →
//                   `prepayment.cancel`; a request nobody answered waits (D136 2.27), its hold
//                   read back at its deadline
//   cancelling      cancel the payment at the provider (`release`; `findByPaymentId` when the hold's
//                   call had no answer) → `prepayment.settle`, on the provider's word that it is
//                   cancelled. `failed` is not that word: a declined payment still takes another
//                   card (#1215)
//
// Every provider call is recorded before and after (`payment.step`, D127 3.9) under a key that is
// the same on every retry, so a call that landed is never made twice. A refused or unanswered
// capture or release is read back before anything is settled, a reading that says the money was
// taken is recorded as taken whatever was asked, and a payment still open after its release was
// refused or went unanswered is asked again under a new key until it is gone. Only the provider
// methods the table payment uses are called. A hold is asked about at the account it was made at,
// which the payment keeps (`accountToAsk`, #1287). The platform's gate (`prepaymentsAllowed`) is read
// before a hold is asked for: closed, a prepayment with no hold asked for yet is let go, never held;
// one whose hold may have been made is looked for at the provider first. This module must not import
// `./payments.ts` (it imports this one): what it needs from there comes in as a `PrepaymentKit`.
//
// While paying is stopped, a confirmed prepayment is not captured: its hold is kept and it is taken
// once paying works again (D214 number 11, `captureWaits`).

import {
  type Currency,
  isAccountRefusal,
  PaymentIdSchema,
  type PaymentJob,
  type PaymentProvider,
  type ProviderPayment,
  providerRef,
} from '@restro/core'
import {
  CHARGED_BEFORE_REASON,
  chargedBeforeThis,
  type PAYMENT_STEP_NAMES,
  type PrepaymentEndReason,
  paidAnotherWay,
  prepaymentCaptureDue,
  prepaymentCaptureMinor,
  prepaymentNextStep,
  prepaymentOf,
} from '@restro/core/service'
import { type DbPool, payments, reservations, venues, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import type { Logger } from '../logger'
import { refusalFields } from '../payments/refusal-log'
import {
  accountToAsk,
  accountUnrecorded,
  callIdOf,
  captureWaits,
  type StepRecorded,
} from './payment-account'
import { type PrepaymentReceiptKit, prepaymentReceiptStep } from './prepayment-receipt'

/** How many steps one prepare run takes at most (a hold, a check's hand-over, a capture). */
const PREPARE_STEPS = 6

type StepName = (typeof PAYMENT_STEP_NAMES)[number]
type StepOutcome = 'attempting' | 'done' | 'refused' | 'unknown'

/** What a worker command answered: where the prepayment stands, or the refusal's code. */
export interface PrepaymentApplied {
  readonly state: string | null
  readonly code: string | null
  readonly details: Readonly<Record<string, unknown>>
}

/** The venue's account with its provider. */
export interface PrepaymentAccount {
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
export interface PrepaymentKit {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  readonly target: PaymentJob
  /** The platform's gate (`prepaymentsAllowed`): closed, no hold is asked for. */
  readonly allowed: boolean
  apply(command: Record<string, unknown> & { readonly type: string }): Promise<PrepaymentApplied>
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
  account(): Promise<PrepaymentAccount | null>
  /** Whether Restro was removed from the account this payment was asked at (D213). */
  accountGone(payment: {
    readonly providerKind: string
    readonly providerAccountRef: string | null
  }): Promise<boolean>
  /** Whether a capture of this payment has no definite answer: the money may be taken (D213). */
  captureUnanswered(): Promise<boolean>
  currency(code: string): Currency
  queuePrepare(afterSeconds?: number): Promise<void>
  queueCheck(afterMs: number): Promise<void>
  /** Thrown when a step concluded nothing: the job is tried again. */
  retry(message: string): Error
  /** The receipt's POS, the guest's address and the sender (#585). */
  readonly receipt: PrepaymentReceiptKit
}

/** Where the prepayment stands after a run, or that it is gone. */
export type PrepaymentRunOutcome =
  | { readonly kind: 'at'; readonly state: string }
  | { readonly kind: 'missing' }

/** The prepayment, what its reservation says of it, and whether it is to be taken. */
async function read(kit: PrepaymentKit) {
  return withTenant(kit.pool, kit.target.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.id, kit.target.paymentId), eq(payments.venueId, kit.target.venueId)))
    const payment = row === undefined ? null : prepaymentOf(row)
    if (payment === null) return null
    const [reservation] = await tx
      .select({
        status: reservations.status,
        deletedAt: reservations.deletedAt,
        prepayMinor: reservations.prepayMinor,
        prepayMethod: reservations.prepayMethod,
      })
      .from(reservations)
      .where(eq(reservations.id, payment.reservationId))
    const captureDue = await prepaymentCaptureDue(tx, payment.reservationId, payment.id)
    const chargedBefore = await chargedBeforeThis(
      tx,
      kit.target.venueId,
      payment.reservationId,
      payment.id,
    )
    return { payment, reservation: reservation ?? null, captureDue, chargedBefore }
  })
}

type Read = NonNullable<Awaited<ReturnType<typeof read>>>

/**
 * After a refused capture: a hold that no longer stands. Never asked of a release: a declined
 * payment reads `failed` too, and still takes another card (#1215).
 */
function isOver(payment: ProviderPayment): boolean {
  return payment.status === 'released' || payment.status === 'failed'
}

/** Why a refused hold lets the prepayment go. */
function holdRefusalReason(code: string | null): PrepaymentEndReason {
  if (code === 'amount_too_small') return 'below_minimum'
  return isAccountRefusal(code) ? 'paying_paused' : 'hold_refused'
}

/** The reading a check records, restated field by field (as `payment.check`). */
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
  }
}

/** The hold's description, as the guest's bank may show it: the venue's name. */
async function descriptionOf(kit: PrepaymentKit): Promise<string> {
  const [row] = await withTenant(kit.pool, kit.target.tenantId, (tx) =>
    tx.select({ name: venues.name }).from(venues).where(eq(venues.id, kit.target.venueId)),
  )
  const name = row?.name?.trim() ?? ''
  return (name === '' ? 'Restro' : name).slice(0, 200)
}

/** `priced`: the hold, asked for once (D127 3.15). */
async function hold(kit: PrepaymentKit, { payment, chargedBefore }: Read): Promise<void> {
  const settle = (reason: PrepaymentEndReason) =>
    kit.apply({ type: 'prepayment.settle', paymentId: payment.id, from: 'priced', reason })
  // Read before the gate, the account and the amount are: whatever they say now, a hold an earlier
  // call may have made is not settled before the provider was asked for it (#1287).
  const earlier = await kit.latestStep('createHold')
  if (earlier !== null) {
    // A refusal settles as it did; any other earlier call may have made a hold: it is cancelled,
    // and the cancel finds the hold and releases it.
    if (earlier.outcome === 'refused') await settle(holdRefusalReason(earlier.answer))
    else await kit.apply({ type: 'prepayment.hold_unknown', paymentId: payment.id })
    return
  }
  if (chargedBefore) {
    await settle(CHARGED_BEFORE_REASON)
    return
  }
  if (!kit.allowed) {
    await settle('prepayments_closed')
    return
  }
  const account = await kit.account()
  if (
    account === null ||
    account.accountRef === null ||
    account.providerKind !== payment.providerKind ||
    account.state !== 'connected'
  ) {
    await settle(account?.state === 'lost_access' ? 'paying_paused' : 'paying_not_offered')
    return
  }
  if (account.payingPausedAt !== null) {
    await settle('paying_paused')
    return
  }
  const amountMinor = payment.amountMinor
  if (amountMinor === null || amountMinor <= 0) {
    await settle('below_minimum')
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
    })
  } catch (error) {
    kit.log.warn({ paymentId: payment.id, err: error }, 'the prepayment hold could not be made')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'unknown') {
    await step('unknown', outcome.reason === 'threw' ? 'threw' : 'unknown', callIdOf(outcome))
    await kit.apply({ type: 'prepayment.hold_unknown', paymentId: payment.id })
    return
  }
  if (outcome.kind === 'refused') {
    kit.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to make a prepayment hold',
    )
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    await settle(holdRefusalReason(outcome.refusal.code))
    return
  }
  await step('done', null, callIdOf(outcome))
  const made = await kit.apply({
    type: 'prepayment.hold_created',
    paymentId: payment.id,
    providerPaymentRef: outcome.result.paymentRef.provider,
    formValues: { ...outcome.result.form },
  })
  // The form's deadline check: the guest's own return comes sooner.
  if (made.state === 'awaiting_guest') {
    const after = await read(kit)
    const ends = after?.payment.sessionEndsAt ?? null
    if (ends !== null) await kit.queueCheck(ends.getTime() - kit.now().getTime())
  }
}

/** Records that the money was taken, as the provider answered or reads it. */
async function recordTaken(kit: PrepaymentKit, paymentId: string, capturedMinor: number) {
  await kit.apply({
    type: 'prepayment.captured',
    paymentId,
    outcome: 'captured',
    capturedMinor,
    code: null,
  })
}

/**
 * Ends a prepayment whose account the venue removed Restro from (D213). False where nothing was
 * written, one with an unanswered capture and no recorded removal included (D214): it goes on as
 * before, open and visible.
 */
async function endAtRemovedAccount(kit: PrepaymentKit, { payment }: Read): Promise<boolean> {
  if (payment.settledAt !== null) return false
  if (!(await kit.accountGone(payment)) && !(await accountUnrecorded(kit, payment))) return false
  const ended = await kit.apply({ type: 'prepayment.account_gone', paymentId: payment.id })
  return ended.code === null && ended.details.changed === true
}

/** `cancelling`: release the hold, if there is one, then settle the prepayment. */
async function release(kit: PrepaymentKit, { payment }: Read): Promise<void> {
  const settle = () =>
    kit.apply({
      type: 'prepayment.settle',
      paymentId: payment.id,
      from: 'cancelling',
      reason: 'cancelled',
    })
  /**
   * Records what a reading shows: taken (a capture of ours that landed, or the venue's own in its
   * dashboard), or let go. False where a card is held or still could be, a declined payment
   * (`failed`) included: only `released` proves the provider takes no card for it any more (#1215).
   */
  const ended = async (reading: ProviderPayment): Promise<boolean> => {
    if (reading.status === 'captured') await recordTaken(kit, payment.id, reading.capturedMinor)
    else if (reading.status === 'released') await settle()
    else return false
    return true
  }
  const asked = await accountToAsk(kit, payment)
  if (asked.kind === 'never_asked') {
    // No call was ever made, so nothing is held.
    await settle()
    return
  }
  if (asked.kind === 'none') {
    throw kit.retry('there is no account to ask about a prepayment hold that may stand')
  }
  const { provider, accountRef } = asked
  /** The account has no such payment: nothing is held, where that account's word proves it (#1287). */
  const notFound = async () => {
    if (!asked.notFoundIsProof) {
      throw kit.retry('a prepayment hold may stand at an account that is not known')
    }
    if (await kit.captureUnanswered()) {
      throw kit.retry('a prepayment may have been taken, and the provider shows no hold')
    }
    await settle()
  }
  let paymentRef = payment.providerPaymentRef
  if (paymentRef === null) {
    // The hold's call may have reached the provider: ask (D127 3.9).
    const find = kit.recordStep('findByPaymentId', `${payment.id}:find`)
    await find('attempting')
    const found = await provider.findByPaymentId(accountRef, PaymentIdSchema.parse(payment.id))
    if (!found.complete) {
      await find('unknown', 'incomplete', callIdOf(found))
      throw kit.retry('the provider could not say whether a prepayment hold was made')
    }
    await find('done', found.value === null ? 'none' : 'found', callIdOf(found))
    if (found.value === null) {
      await notFound()
      return
    }
    if (await ended(found.value)) return
    paymentRef = found.value.ref.provider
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
      throw kit.retry('the refused prepayment hold could not be read back')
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
    kit.log.warn({ paymentId: payment.id, err: error }, 'the prepayment hold could not be released')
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
  // key, at once (unknown) or by the recovery (refused).
  const reading = await provider.readPayment(accountRef, providerRef(paymentRef))
  const gone = reading.complete && reading.value.status === 'released'
  if (outcome.kind === 'refused') {
    await step('refused', outcome.refusal.code, callIdOf(outcome))
    if (reading.complete && (await ended(reading.value))) return
    kit.log.error(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider refused to release a prepayment Restro let go',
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
  throw kit.retry('the prepayment release has an unknown outcome')
}

/**
 * Refusals of a capture that say nothing about whether the money can be taken: our key was used
 * with another request, or the payment is taken already. The reading answers instead.
 */
const NOT_A_NO: readonly string[] = ['key_reused', 'already_captured']

/**
 * `held`, to be taken: take the amount (never above what the card holds). While paying is stopped at
 * the venue nothing is asked and nothing is recorded: the booking keeps its hold, and the recovery's
 * tick comes back to it (D214 number 11).
 */
async function capture(kit: PrepaymentKit, { payment, reservation }: Read): Promise<void> {
  if (await captureWaits(kit, payment)) return
  const asked = await accountToAsk(kit, payment)
  if (asked.kind !== 'ask') {
    throw kit.retry('there is no account to take a prepayment hold at')
  }
  const amountMinor = prepaymentCaptureMinor(payment, reservation ?? { prepayMinor: null })
  if (payment.providerPaymentRef === null || amountMinor === null || amountMinor <= 0) {
    throw kit.retry('the prepayment has no hold to take')
  }
  const { provider, accountRef } = asked
  const paymentRef = providerRef(payment.providerPaymentRef)
  const idempotencyKey = await kit.providerKey('capture')
  const step = kit.recordStep('capture', idempotencyKey)
  const attempt = await step('attempting')
  // Paying stopped since the look above: it waits, as it does there.
  if (attempt === 'paying_stopped') return
  // An earlier prepayment of the booking was charged after all since the look at it (#1290): no call
  // may follow, and the retry lets this hold go.
  if (attempt === 'stopped') throw kit.retry('the prepayment is not to be taken')
  let outcome: Awaited<ReturnType<PaymentProvider['capture']>>
  try {
    outcome = await provider.capture({ accountRef, paymentRef, amountMinor, idempotencyKey })
  } catch (error) {
    kit.log.warn({ paymentId: payment.id, err: error }, 'the prepayment capture threw')
    outcome = { kind: 'unknown', reason: 'threw' }
  }
  if (outcome.kind === 'done') {
    await step('done', null, callIdOf(outcome))
    await recordTaken(kit, payment.id, outcome.result.capturedMinor)
    return
  }
  // Refused or unanswered: the provider is read before anything is settled, since an earlier call
  // of ours may have landed, its answer lost.
  const refusal = outcome.kind === 'refused' ? outcome.refusal.code : null
  if (outcome.kind === 'refused' && refusal !== 'already_captured') {
    kit.log.warn(
      { paymentId: payment.id, ...refusalFields(outcome.refusal) },
      'the provider answered a prepayment’s capture with a refusal; the payment is read back next',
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
  if (reading.complete && landed) {
    await recordTaken(kit, payment.id, reading.value.capturedMinor)
    return
  }
  // A no with the money not taken: the hold, where it still stands, is let go next.
  if (gone || (held && !again)) {
    await kit.apply({
      type: 'prepayment.captured',
      paymentId: payment.id,
      outcome: 'refused',
      capturedMinor: null,
      code: refusal ?? 'not_held',
      holdStands: held,
    })
    return
  }
  throw kit.retry('the prepayment capture has an unknown outcome')
}

/** A held prepayment: what its reservation, and the booking's earlier prepayments, say now. */
async function decide(kit: PrepaymentKit, found: Read): Promise<void> {
  const next = prepaymentNextStep(found.reservation, found.captureDue, found.chargedBefore)
  if (next === 'capture') {
    await capture(kit, found)
    return
  }
  if (next === 'release') {
    const method = found.reservation?.prepayMethod ?? null
    // Money on the record another way (cash at the club, #583) lets the hold go under that name.
    const reason = paidAnotherWay(method)
      ? `paid_${method}`
      : found.chargedBefore
        ? CHARGED_BEFORE_REASON
        : found.reservation === null || found.reservation.deletedAt !== null
          ? 'deleted'
          : found.reservation.status
    await kit.apply({
      type: 'prepayment.cancel',
      paymentId: found.payment.id,
      reason: /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'cancelled',
    })
  }
}

/**
 * `payment-prepare` for a prepayment: moves it as far as it goes without the guest. Throws the
 * kit's retry error when a step concluded nothing.
 */
export async function preparePrepayment(kit: PrepaymentKit): Promise<PrepaymentRunOutcome> {
  let last: string | null = null
  for (let steps = 0; steps < PREPARE_STEPS; steps += 1) {
    const found = await read(kit)
    if (found === null) return { kind: 'missing' }
    const { payment } = found
    const where = `${payment.state}:${payment.reason}:${found.reservation?.status}`
    if (where === last) return { kind: 'at', state: payment.state }
    last = where
    if (await endAtRemovedAccount(kit, found)) continue
    if (payment.state === 'priced') await hold(kit, found)
    else if (payment.state === 'cancelling') await release(kit, found)
    else if (payment.state === 'held') await decide(kit, found)
    // The guest has paid already, by a card charged after all: the form takes no second one.
    else if (payment.state === 'awaiting_guest' && found.chargedBefore)
      await kit.apply({
        type: 'prepayment.cancel',
        paymentId: payment.id,
        reason: CHARGED_BEFORE_REASON,
      })
    else if (payment.state === 'captured') {
      // Taken: the receipt is due now (#585), issued by the POS or owed at the till.
      await prepaymentReceiptStep(kit, payment)
      return { kind: 'at', state: payment.state }
    } else return { kind: 'at', state: payment.state }
  }
  const found = await read(kit)
  return found === null ? { kind: 'missing' } : { kind: 'at', state: found.payment.state }
}

/**
 * `payment-check` for a prepayment: reads the provider while the guest is at the card form, and a
 * held one's hold at its deadline (`prepayment.check`); hands anything with a next step to the
 * prepare job.
 */
export async function checkPrepayment(kit: PrepaymentKit): Promise<PrepaymentRunOutcome> {
  const found = await read(kit)
  if (found === null) return { kind: 'missing' }
  const { payment } = found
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
    throw kit.retry('there is no account to read a prepayment hold at')
  }
  const read_ = await asked.provider.readPayment(
    asked.accountRef,
    providerRef(payment.providerPaymentRef),
  )
  if (!read_.complete) throw kit.retry("the provider's prepayment could not be read")
  const checked = await kit.apply({
    type: 'prepayment.check',
    paymentId: payment.id,
    reading: readingOf(read_.value),
  })
  const state = checked.state ?? payment.state
  if (state === 'cancelling' || (state === 'held' && checked.details.next !== 'wait')) {
    await kit.queuePrepare()
  } else if (checked.state === 'awaiting_guest' && payment.sessionEndsAt !== null) {
    // Never after a refusal: past the form's end it would ask the provider again every second. The
    // recovery comes back to it.
    await kit.queueCheck(payment.sessionEndsAt.getTime() - kit.now().getTime())
  }
  return { kind: 'at', state }
}
