// A booking's prepayment as staff read it (#583; spec #322, Implementation Decisions 4; D136): one
// pure reading of the reservation's `prepay_` columns and its payment, so the list, the sheet, the
// Confirm dialog, the Tonight warning and the commands never disagree on where it stands. Pure: no
// database, no clock of its own (`now` is handed in).
//
//   none      nothing was asked: a booking by phone, until its payment link is sent;
//   pending   asked, the card not held yet: "Prepayment pending" (a booking from the booking page,
//             or one whose payment link was sent);
//   held      the guest's card holds it, until its capture deadline (`captureBefore`, the
//             provider's own: never a constant here);
//   taken     the money is on the reservation: taken at Confirm, or recorded by hand ("Paid in
//             cash", the money record's method, #584);
//   released  let go (Decline, a cancel, a capture refused);
//   checking  the hold's deadline has passed and the payment has not ended: the money may have been
//             taken, or may still be. Only the payment's ending says which, never the clock (D214),
//             so it is asked for neither by link nor in cash;
//   lapsed    the hold ran out at its deadline with nobody's answer: "No longer paid". Read from the
//             payment's own reason only (`expired`, set when the check found the hold gone);
//   unknown   the payment ended with nobody knowing whether it was taken: Restro lost access to the
//             venue's payment account while an ask for the money had no definite answer
//             (`outcome_unknown`, D213), or a person closed it as unresolved
//             (`prepaymentUnresolved`, D214). It is asked for again neither by link nor in cash;
//   charged_late  the payment ended not charged, or unknown, and the provider said later that the
//             card was charged (`lateCharge`, #1290): the guest has paid. Asked for in no way until
//             the money is recorded by hand or the provider gave it back in full.
//
// The payment's own ending is read before the reservation's `prepay_state`, which may still say
// `held` or `asked` after such an ending.
//
// The 48-hour warning stands at `captureBefore − 48 h`: a to-do for whoever answers the request,
// raised once per hold by the worker (`prepayment.warn`), never repeated.

import type { PAYMENT_STATES } from '@restro/db'

import type { LateChargeFact } from '../late-charge'
import { END_STATUSES } from './status'

/** Where a booking's prepayment stands, for staff. */
export type PrepaymentLife =
  | 'none'
  | 'pending'
  | 'held'
  | 'checking'
  | 'taken'
  | 'released'
  | 'lapsed'
  | 'unknown'
  | 'charged_late'

/** Every life, in the order a booking goes through them. */
export const PREPAYMENT_LIVES = [
  'none',
  'pending',
  'held',
  'checking',
  'taken',
  'released',
  'lapsed',
  'unknown',
  'charged_late',
] as const satisfies readonly PrepaymentLife[]

/** How long before the hold's own deadline the warning is raised. */
export const PREPAYMENT_WARN_BEFORE_MS = 48 * 60 * 60_000

/** The payment reason a hold that ran out at its deadline is let go with (`prepayment.check`). */
export const HOLD_LAPSED_REASON = 'expired'

/** The reason a prepayment closed as unresolved carries (its state is `unconfirmed`, #661). */
export const CLOSED_UNRESOLVED = 'closed_unresolved'

/** True where a person closed the prepayment as unresolved: Restro never learnt how it ended. */
export function prepaymentUnresolved(payment: {
  readonly state: string
  readonly reason: string | null
}): boolean {
  return payment.state === 'unconfirmed' && payment.reason === CLOSED_UNRESOLVED
}

/** What the reading needs of the reservation and its payment. */
export interface PrepaymentFacts {
  /** `reservations.prepay_state`. */
  readonly prepayState: string
  /** `reservations.prepay_method`: how the money came, where it is on the record (#584). */
  readonly prepayMethod: string | null
  /** The reservation's prepayment (`prepay_payment_id`), or null where none was made. */
  readonly payment: {
    readonly state: string
    readonly reason: string | null
    readonly captureBefore: Date | null
  } | null
  /**
   * That a prepayment of the booking was charged after it had ended (`lateChargeFact`, #1290): the
   * charge stands, or the one of `payment` was given back in full; null for neither.
   */
  readonly lateCharge: LateChargeFact
}

/** How a prepayment ended because Restro lost access to the venue's payment account (D213). */
export type AccessLostEnding = 'not_charged' | 'outcome_unknown'

/**
 * That ending of the payment, or null for every other state. Every state is named, so a new one
 * fails the type check here instead of reading as one it is not.
 */
export function accessLostEnding(state: string): AccessLostEnding | null {
  switch (state as (typeof PAYMENT_STATES)[number]) {
    case 'not_charged':
      return 'not_charged'
    case 'outcome_unknown':
      return 'outcome_unknown'
    case 'requested':
    case 'priced':
    case 'awaiting_guest':
    case 'held':
    case 'queued':
    case 'isolated':
    case 'entered':
    case 'checked':
    case 'closed':
    case 'cancelling':
    case 'captured':
    case 'released':
    case 'unconfirmed':
    case 'stranded':
    case 'capture_failed':
      return null
  }
}

/** Where the prepayment stands at `now`. */
export function prepaymentLife(facts: PrepaymentFacts, now: Date): PrepaymentLife {
  // Money on the record is money on the reservation, however it came.
  if (facts.prepayMethod !== null) return 'taken'
  // Before a newer payment's own state: the guest has paid, whatever was asked of them since.
  if (facts.lateCharge === 'standing') return 'charged_late'
  const ending = facts.payment === null ? null : accessLostEnding(facts.payment.state)
  if (
    ending === 'outcome_unknown' ||
    (facts.payment !== null && prepaymentUnresolved(facts.payment))
  ) {
    // Charged and given back in full: known after all, and nothing of it is kept.
    return facts.lateCharge === 'returned' ? 'released' : 'unknown'
  }
  switch (facts.prepayState) {
    case 'asked':
      return 'pending'
    case 'held': {
      // Never charged, and Restro can no longer reach the hold: let go, whatever its deadline.
      if (ending === 'not_charged') return 'released'
      const before = facts.payment?.captureBefore ?? null
      return before !== null && now.getTime() >= before.getTime() ? 'checking' : 'held'
    }
    case 'taken':
      return 'taken'
    case 'released':
      if (ending === 'not_charged') return 'released'
      return facts.payment?.reason === HOLD_LAPSED_REASON ? 'lapsed' : 'released'
    default:
      return 'none'
  }
}

/** When the 48-hour warning is due: the provider's deadline less 48 hours; null with none. */
export function prepaymentWarnAt(captureBefore: Date | null): Date | null {
  if (captureBefore === null || Number.isNaN(captureBefore.getTime())) return null
  return new Date(captureBefore.getTime() - PREPAYMENT_WARN_BEFORE_MS)
}

/**
 * True when the worker raises the warning now: the card is held, the request still waits for its
 * answer, the deadline is known and within 48 hours (and not past), and no warning was raised for
 * this hold yet. A confirmed booking needs none: its money is taken at Confirm.
 */
export function prepaymentWarnDue(
  facts: PrepaymentFacts & { readonly status: string; readonly warned: boolean },
  now: Date,
): boolean {
  if (facts.warned || facts.status !== 'requested') return false
  if (facts.payment?.state !== 'held') return false
  if (prepaymentLife(facts, now) !== 'held') return false
  const warnAt = prepaymentWarnAt(facts.payment.captureBefore)
  return warnAt !== null && now.getTime() >= warnAt.getTime()
}

/** The statuses a booking can still be paid for ahead: not answered yet, or confirmed. */
const AHEAD: readonly string[] = ['requested', 'reserved']

/** The statuses money can be recorded at by hand: ahead, or the party already here. */
const PAYABLE: readonly string[] = [...AHEAD, 'waiting', 'seated']

/** True when the prepayment wants money from the guest: the Pending chip counts it. */
export function prepaymentWanted(life: PrepaymentLife): boolean {
  return life === 'pending' || life === 'lapsed'
}

/**
 * True when "Send payment link" may be offered: a booking still ahead whose card is not held and
 * whose money is not on the record. A phone booking (`none`) gets its first link this way; a lapsed
 * or let-go one gets another. Never one still being checked, nor one nobody knows the outcome of
 * (D213, D214), nor one charged after it had ended (#1290): it could be paid twice.
 */
export function paymentLinkOffered(life: PrepaymentLife, status: string): boolean {
  return (
    AHEAD.includes(status) &&
    (life === 'none' || life === 'pending' || life === 'lapsed' || life === 'released')
  )
}

/** True when "Paid in cash" may be offered: money asked for and not in, the party still to come. */
export function paidInCashOffered(life: PrepaymentLife, status: string): boolean {
  return (
    PAYABLE.includes(status) && (life === 'pending' || life === 'lapsed' || life === 'released')
  )
}

/**
 * True when "Record money…" may be offered (#584, #669): never while the guest's card holds the
 * money or the hold is still being checked (the provider settles it), and while the money is still
 * wanted only once the booking is closed (`END_STATUSES`: finished, no-show, cancelled, not seated,
 * declined), where "Paid in cash" is no longer offered. Recording it there ends the pending
 * prepayment. With an `unknown` one, or one charged after it had ended, it is how a person records
 * what they found in the payment account used then (D213, D214, #1290).
 */
export function recordMoneyOffered(life: PrepaymentLife, status: string): boolean {
  if (life === 'held' || life === 'checking') return false
  return !prepaymentWanted(life) || (END_STATUSES as readonly string[]).includes(status)
}

/** True when Confirm offers to send the payment link again: the hold was let go at its deadline. */
export function confirmOffersLink(life: PrepaymentLife): boolean {
  return life === 'lapsed'
}
