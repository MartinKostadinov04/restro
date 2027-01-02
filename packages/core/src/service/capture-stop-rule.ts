// The one rule of the "capture stopped" record (#1290, D214): which payments Restro may promise never
// to charge, and the row that says so (`CAPTURE_STOPPED_STEP`). `payment.stop_capture` writes it for
// one payment, a stop of paying for every live payment at the account, and the commands that record
// a hold for one that lands while paying is stopped. Whoever writes it holds the payment's row lock.
//
// A module of its own below `./pay`: a pause (`./paying-pause`) needs the rule too, and `./pay`
// imports the pause.

import { paymentAccounts, paymentSteps, payments, type ReadTx } from '@restro/db'
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'

import { goneReason, payingStopped, readAccountChecks } from '../payment-connection'
import {
  accessStillRefused,
  anyCaptureUnanswered,
  CAPTURE_STOPPED_STEP,
  captureStopped,
  closeAttempted,
  isFinalPaymentState,
  stepsNamed,
} from './capture-state'
import type { ServiceTx } from './definition'
import type { ResultDetails } from './results'
import { type AccountCauses, causeAt, type KeptAt } from './stop-cause'

/**
 * Why a payment ended when the provider refused Restro's access as the money was asked for, and not
 * the card (#1290): the guest is never offered another card, which would be refused too.
 */
export const ACCESS_REFUSED_REASON = 'access_refused'

/** Why a payment is recorded when paying is stopped at the venue: its guest is told it is paused. */
export const PAUSED_REASON = 'paying_paused'

/**
 * Why Restro will never charge a payment: the provider refuses Restro's access, or paying is paused.
 * Either way its guest is told that paying is paused.
 */
export const STOPPED_REASONS = [ACCESS_REFUSED_REASON, PAUSED_REASON] as const
type StoppedReason = (typeof STOPPED_REASONS)[number]

/** What the rule reads of a payment. */
type Stoppable = Pick<
  typeof payments.$inferSelect,
  'id' | 'kind' | 'state' | 'reason' | 'capturedMinor' | 'sharedMinor'
>

/** Why a payment may not be stopped, as `payment.stop_capture` refuses it. */
export interface StopRefusal {
  readonly code: string
  readonly details?: ResultDetails
}

/**
 * Null where Restro may promise never to charge the payment. Otherwise why not:
 * - `payment_mismatch`: a booking's prepayment, which waits for paying to work again (D214);
 * - `payment_captured`: the whole payment was charged. A group payment with some cards charged may
 *   be stopped: the record is about the others;
 * - `payment_final`: the payment is over. One that waits for a manager's answer about its entry
 *   (`enter_unknown`, `entered_check_failed`) is not: that answer may still lead to a charge;
 * - `close_attempted`: the bill is closed on the POS, or may be, before its money was taken (D127's
 *   earlier order), so its money is still to be taken;
 * - `capture_unanswered`: a capture has no definite answer, so a guest may have been charged.
 */
export async function stopRefusal(stx: ServiceTx, payment: Stoppable): Promise<StopRefusal | null> {
  if (payment.kind === 'prepayment') {
    return { code: 'payment_mismatch', details: { reason: 'kind' } }
  }
  if (payment.capturedMinor !== null) return { code: 'payment_captured' }
  if (isFinalPaymentState(payment.state) && payment.state !== 'unconfirmed') {
    return { code: 'payment_final', details: { state: payment.state } }
  }
  const closed = payment.state === 'closed' || payment.reason === 'receipt_printed'
  if (closed || (await closeAttempted(stx, payment.id))) return { code: 'close_attempted' }
  if (await anyCaptureUnanswered(stx, payment)) return { code: 'capture_unanswered' }
  return null
}

/** What the record says (`access_refused` or `paying_paused`), or null while there is none. */
export async function stoppedWhy(stx: ServiceTx, id: string): Promise<string | null> {
  const [record] = await stepsNamed(stx, id, CAPTURE_STOPPED_STEP)
  return record === undefined ? null : (record.answer ?? PAUSED_REASON)
}

/** How a payment that Restro will never charge ends. */
export interface StoppedEnding {
  /** Why Restro stopped, as the record says it: every ending says the same, whoever carries it out. */
  readonly why: StoppedReason
  /** The provider as it was then, where it refused Restro's access: the alert and the Log name it. */
  readonly provider: Readonly<Record<string, string>>
  /** What the Log's line of the ending says. */
  readonly logged: Readonly<Record<string, string>>
}

/** What the record makes of the payment's ending; null while it may still be charged. */
export async function stoppedEnding(
  stx: ServiceTx,
  payment: Pick<typeof payments.$inferSelect, 'id' | 'providerKind'>,
): Promise<StoppedEnding | null> {
  const said = await stoppedWhy(stx, payment.id)
  if (said === null) return null
  const why = STOPPED_REASONS.find((reason) => reason === said) ?? PAUSED_REASON
  const provider: Record<string, string> =
    why === ACCESS_REFUSED_REASON ? { providerKind: payment.providerKind } : {}
  return { why, provider, logged: { cause: why, ...provider } }
}

/**
 * Writes the record, with the Log entry of what stopped the payment (`stop-cause.ts`): the first
 * cause, which a later one never replaces. The caller asked `stopRefusal` and `captureStopped` first.
 */
export async function recordStopped(
  stx: ServiceTx,
  id: string,
  reason: string,
  causeSeq: number | null,
): Promise<void> {
  await stx.tx.insert(paymentSteps).values({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    paymentId: id,
    step: CAPTURE_STOPPED_STEP,
    outcome: 'done',
    answer: reason,
    causeSeq,
    // Read under the payment's lock, not when the transaction began: an ending with no entry of its
    // own asks which of the two came first.
    at: sql`clock_timestamp()`,
    ...stx.provenance,
  })
}

/**
 * What a stop of paying writes for a payment. One whose capture was just refused for Restro's access
 * says so: that refusal is what stops paying, so the stop can come before the worker's own record,
 * and the table would never be told why its payment ended.
 */
async function reasonOfStop(stx: ServiceTx, id: string): Promise<string> {
  return (await accessStillRefused(stx, id)) ? ACCESS_REFUSED_REASON : PAUSED_REASON
}

/**
 * True while paying is stopped at the account a payment (or one card of a group payment) is kept
 * at, and it can work again. Not at an account that ended for Restro, whose payments end as a
 * removal says (`./payment-account-gone`), and not at one the venue used earlier.
 *
 * Read without a lock: a stop locks the account and then its payments, so the opposite order here
 * could end in a deadlock. Under the payment's lock it is enough: a stop that commits later waits
 * for this payment, and then sees what was written. A guest's read asks it too (`guest-stopped.ts`):
 * it decides nothing, only what their phone says until its next read.
 */
export async function payingStoppedAt(
  stx: { readonly tx: Pick<ReadTx, 'select'>; readonly venueId: string },
  kept: KeptAt,
): Promise<boolean> {
  return (await stoppedAccount(stx, kept)) !== null
}

/** The venue's account row, as far as the rule of `payingStoppedAt` goes. */
export interface AccountRow {
  readonly providerKind: string
  readonly accountRef: string | null
  readonly state: string
  readonly payingPausedAt: Date | null
  readonly checks: unknown
}

/** The rule of `payingStoppedAt` over a row already read: a read of many payments asks it too. */
export function stoppedAtAccount(account: AccountRow, kept: KeptAt): boolean {
  if (account.providerKind !== kept.providerKind) return false
  if (kept.providerAccountRef !== null && kept.providerAccountRef !== account.accountRef) {
    return false
  }
  if (goneReason(readAccountChecks(account.checks).lostReason) !== null) return false
  return payingStopped(account)
}

/** The venue's account where `payingStoppedAt` holds, or null: one read decides and says why. */
async function stoppedAccount(
  stx: { readonly tx: Pick<ReadTx, 'select'>; readonly venueId: string },
  kept: KeptAt,
) {
  const [account] = await stx.tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      state: paymentAccounts.state,
      payingPausedAt: paymentAccounts.payingPausedAt,
      pausedSeq: paymentAccounts.payingPausedSeq,
      breaker: paymentAccounts.breaker,
      checks: paymentAccounts.checks,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
  if (account === undefined || !stoppedAtAccount(account, kept)) return null
  return { ...account, pausedAt: account.payingPausedAt }
}

/**
 * A hold that landed while paying is stopped is recorded in the command that records the hold, so
 * no capture can follow it. `kept` is the account the hold stands at. True when it is recorded now.
 */
export async function stopHeldWhilePaused(
  stx: ServiceTx,
  payment: Stoppable,
  kept: KeptAt,
): Promise<boolean> {
  const account = await stoppedAccount(stx, kept)
  if (account === null) return false
  if (await captureStopped(stx, payment.id)) return false
  if ((await stopRefusal(stx, payment)) !== null) return false
  const reason = await reasonOfStop(stx, payment.id)
  await recordStopped(
    stx,
    payment.id,
    reason,
    causeAt(account, kept, reason === ACCESS_REFUSED_REASON),
  )
  return true
}

/**
 * Paying stops at the venue's account: every live payment at it that may be stopped is recorded, in
 * the stop's own transaction. One that may not be stopped is left alone. The caller holds the
 * account's row lock, whose place in the lock order comes before every payment (`account:` before
 * `py_`), and takes no other lock after this.
 *
 * Nobody is told by it and nothing is ended here: an ordinary job ends each payment
 * (`payment.end_stopped`, or the song's own road), which the recovery's tick starts.
 */
export async function stopLivePayments(
  stx: ServiceTx,
  /** The account as this stop leaves it: what stops it now is what its payments are told. */
  account: AccountCauses,
): Promise<void> {
  // An account that ended for Restro never comes back: its payments end as a removal says.
  if (goneReason(readAccountChecks(account.checks).lostReason) !== null) return
  const live = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        ne(payments.kind, 'prepayment'),
        or(isNull(payments.settledAt), eq(payments.state, 'unconfirmed')),
        isNull(payments.capturedMinor),
        eq(payments.providerKind, account.providerKind),
        account.accountRef === null
          ? isNull(payments.providerAccountRef)
          : or(
              isNull(payments.providerAccountRef),
              eq(payments.providerAccountRef, account.accountRef),
            ),
      ),
    )
  const ids = stx.rows.claim(
    'payment',
    live.map((payment) => payment.id),
  )
  if (ids.length === 0) return
  const locked = await stx.tx
    .select()
    .from(payments)
    .where(and(inArray(payments.id, ids), eq(payments.venueId, stx.venueId)))
    .orderBy(asc(payments.id))
    .for('update')
  for (const payment of locked) {
    if (await captureStopped(stx, payment.id)) continue
    if ((await stopRefusal(stx, payment)) !== null) continue
    const reason = await reasonOfStop(stx, payment.id)
    await recordStopped(
      stx,
      payment.id,
      reason,
      causeAt(account, null, reason === ACCESS_REFUSED_REASON),
    )
  }
}
