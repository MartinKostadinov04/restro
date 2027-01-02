// What a guest's phone may say about their money while paying is stopped, or once Restro recorded
// that it will never charge the payment (#1290, D214 number 7). Reads only; the facts are the
// payment's own rows (`capture-state.ts`), the stop is the one rule of `payingStoppedAt`, or a
// recorded removal of the payment's own account (D213).
//
// "Nothing was charged" stands on the "capture stopped" record alone: until it is written, a phone
// whose payment is stopped reads that it is being checked, and so does one whose card was asked for
// the money and never answered. Absent means neither is so, and the phone reads what it always did.

import { logEntries, paymentAccounts, type ReadTx } from '@restro/db'
import { and, eq, inArray } from 'drizzle-orm'

import { accessRemovedAt } from '../payment-connection'
import { captureAnswers, captureStopped, isFinalPaymentState } from './capture-state'
import { type AccountRow, payingStoppedAt, stoppedAtAccount } from './capture-stop-rule'
import { SHARE_REFUNDED } from './group-payment'
import { chargedAfterLetGo } from './pay'
import { type RefundedRow, refundMadeInFull } from './refund-result'

/**
 * How one guest's money stands at a payment that is stopped:
 * - `checking`: nobody can say yet that nothing was charged;
 * - `uncharged`: Restro will never charge it, and no hold of it is known;
 * - `uncharged_held`: the same, and a hold was made, so the bank may show the amount as pending.
 */
export type GuestStop = 'checking' | 'uncharged' | 'uncharged_held'

/** The same for one guest's card of a shared bill: `charged` was taken before the rest stopped. */
export type GuestHoldStop = GuestStop | 'charged'

/** How a booking's prepayment stands while paying is stopped: nothing of it is ever given up. */
export type GuestPrepaymentStop = 'paused' | 'held' | 'checking'

/** The account a payment, or one card of a group payment, is kept at. */
interface Kept {
  readonly providerKind: string
  readonly providerAccountRef: string | null
}

/** Where a payment's account stands for a guest: working, stopped, or ended for Restro. */
type AccountStop = 'works' | 'stopped' | 'removed'

interface Reads {
  readonly tx: Pick<ReadTx, 'select'>
  readonly venueId: string
}

/** Where the account a payment is kept at stands, by the venue's account row. */
export function accountStopOf(row: AccountRow | null, kept: Kept): AccountStop {
  if (row !== null && stoppedAtAccount(row, kept)) return 'stopped'
  if (kept.providerAccountRef === null) return 'works'
  const account = { providerKind: kept.providerKind, accountRef: kept.providerAccountRef }
  return accessRemovedAt(row, account) ? 'removed' : 'works'
}

async function accountStop(reads: Reads, kept: Kept): Promise<AccountStop> {
  const [row] = await reads.tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      state: paymentAccounts.state,
      payingPausedAt: paymentAccounts.payingPausedAt,
      checks: paymentAccounts.checks,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, reads.venueId))
  return accountStopOf(row ?? null, kept)
}

/** What the stop of a payment reads of it. */
export interface StoppablePayment extends Kept {
  readonly id: string
  readonly state: string
  readonly reason: string | null
  readonly capturedMinor: number | null
  readonly sharedMinor: number | null
}

/** A bill the POS already closed: its money is still to be taken, once paying works again. */
export const billClosed = (payment: Pick<StoppablePayment, 'state' | 'reason'>): boolean =>
  payment.state === 'closed' || payment.reason === 'receipt_printed'

/** The states of a payment whose guest was never shown a card form. */
export const BEFORE_THE_CARD: readonly string[] = ['requested', 'priced']

/** Whether the payment can still change, or was let go: only then does a stop say anything of it. */
const stopSays = (payment: StoppablePayment): boolean =>
  !isFinalPaymentState(payment.state) ||
  payment.state === 'released' ||
  payment.state === 'unconfirmed'

/** The cards the Log says were held at some point (null: the payment's own): the one proof of it. */
export async function heldOnce(
  reads: Reads,
  paymentId: string,
): Promise<ReadonlySet<string | null>> {
  const rows = await reads.tx
    .select({ kind: logEntries.kind, details: logEntries.details })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, reads.venueId),
        eq(logEntries.paymentId, paymentId),
        inArray(logEntries.kind, ['payment.state', 'payment.hold', 'song_request.money']),
        eq(logEntries.toState, 'held'),
      ),
    )
  return new Set(
    rows.map((row) => {
      if (row.kind !== 'payment.hold') return null
      const id = row.details.holdId
      return typeof id === 'string' ? id : null
    }),
  )
}

/** The stop of a payment by one card, a table's or a song's: undefined where there is none. */
export async function paymentStop(
  reads: Reads,
  payment: StoppablePayment,
): Promise<GuestStop | undefined> {
  // A capture that is answered stays as it is.
  if (payment.capturedMinor !== null || !stopSays(payment)) return undefined
  const recorded = !billClosed(payment) && (await captureStopped(reads, payment.id))
  if (payment.state === 'released' && !recorded) return undefined
  if (!recorded && (await accountStop(reads, payment)) === 'works') return undefined
  if ((await captureAnswers(reads, payment)).unanswered.size > 0) return 'checking'
  if (recorded) {
    return (await heldOnce(reads, payment.id)).has(null) ? 'uncharged_held' : 'uncharged'
  }
  return BEFORE_THE_CARD.includes(payment.state) ? undefined : 'checking'
}

/** What the stop of a shared bill reads of one of its cards. */
export interface StoppableHold extends Kept, RefundedRow {
  readonly id: string
  readonly state: string
  readonly reason: string | null
  readonly capturedMinor: number | null
}

/** The stop of a shared bill, for the whole table and for the card of the phone that asks. */
export interface GuestShareStop {
  readonly share?: 'checking' | 'uncharged'
  readonly mine?: GuestHoldStop
  /** The phone's own card was charged and all of it was refunded: the phone follows the table. */
  readonly mineRefunded?: true
}

/** The states of a card whose own ending already says how its money stands. */
const HOLD_SAYS_ITSELF: readonly string[] = ['not_charged', 'outcome_unknown', 'capture_failed']

/**
 * The stop of a bill shared by several cards (way B): the record is one for all of them, so each
 * guest whose card was not charged reads that nothing was, one whose card was charged reads that it
 * was, and one whose card has no answer reads that it is being checked. A charge the provider's
 * refunds cover is no charge any more; one refunded in part, only asked for, or still held by the
 * provider (#1398), still is.
 */
export async function shareStop(
  reads: Reads,
  payment: StoppablePayment,
  holds: readonly StoppableHold[],
  mine: StoppableHold | null,
): Promise<GuestShareStop> {
  // A share that gives its charged cards back says so itself, on every phone.
  if (payment.reason === SHARE_REFUNDED) return {}
  const captured = payment.state === 'captured'
  if (!stopSays(payment) && !captured) return {}
  const recorded = !billClosed(payment) && (await captureStopped(reads, payment.id))
  const ended = captured || payment.state === 'released'
  if (!recorded && (ended || payment.capturedMinor !== null)) return {}
  const stoppedAt = async (kept: Kept) => (await accountStop(reads, kept)) !== 'works'
  const mineStopped = !recorded && mine !== null && (await stoppedAt(mine))
  if (!recorded && !mineStopped && !(await stoppedAt(payment))) return {}
  const { unanswered } = await captureAnswers(reads, payment)
  const charged = holds.some((hold) => hold.state === 'captured' && !chargedAfterLetGo(hold))
  const share = ((): GuestShareStop['share'] => {
    if (captured) return undefined
    if (recorded) return charged || unanswered.size > 0 ? 'checking' : 'uncharged'
    return BEFORE_THE_CARD.includes(payment.state) ? undefined : 'checking'
  })()
  const own = await (async (): Promise<GuestHoldStop | 'refunded' | undefined> => {
    if (mine === null || chargedAfterLetGo(mine) || HOLD_SAYS_ITSELF.includes(mine.state)) {
      return undefined
    }
    if (mine.state === 'captured') {
      if (ended) return undefined
      if (refundMadeInFull(mine)) return 'refunded'
      return recorded ? 'charged' : undefined
    }
    if (unanswered.has(mine.id)) return 'checking'
    if (recorded) {
      return (await heldOnce(reads, payment.id)).has(mine.id) ? 'uncharged_held' : 'uncharged'
    }
    return mine.state === 'requested' || mine.state === 'released' ? undefined : 'checking'
  })()
  return {
    ...(share === undefined ? {} : { share }),
    ...(own === 'refunded' ? { mineRefunded: true } : own === undefined ? {} : { mine: own }),
  }
}

/** What the stop of a booking's prepayment reads of its payment. */
export interface StoppablePrepayment extends Kept {
  readonly id: string
  readonly state: string
  /** The provider's own deadline for taking the hold. */
  readonly captureBefore: Date | null
}

/**
 * The stop of a booking's prepayment, which waits for paying to work again (D214): never "nothing was
 * charged". `payment` is null where the guest has not opened the card form yet, so the venue's
 * account as it stands decides.
 */
export async function prepaymentStop(
  reads: Reads,
  payment: StoppablePrepayment | null,
  now: Date,
): Promise<GuestPrepaymentStop | undefined> {
  if (payment === null) {
    const [account] = await reads.tx
      .select({ kind: paymentAccounts.providerKind })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, reads.venueId))
    if (account === undefined) return undefined
    const kept = { providerKind: account.kind, providerAccountRef: null }
    return (await payingStoppedAt(reads, kept)) ? 'paused' : undefined
  }
  if (isFinalPaymentState(payment.state)) return undefined
  const stop = await accountStop(reads, payment)
  if (stop === 'works') return undefined
  const { unanswered } = await captureAnswers(reads, { id: payment.id, sharedMinor: null })
  if (unanswered.size > 0) return 'checking'
  if (payment.state === 'cancelling') return undefined
  if (payment.state !== 'held') return 'paused'
  // "It can still be taken" is untrue at an account that ended for Restro, and past the hold's own
  // deadline: until the payment's ending says how it went, it is being checked.
  const lapsed = payment.captureBefore !== null && payment.captureBefore <= now
  return stop === 'removed' || lapsed ? 'checking' : 'held'
}
