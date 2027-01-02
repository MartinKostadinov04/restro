// Why a payment stopped before its close, as staff read it (#1516): the one rule behind the
// `payment_check_failed` alert, for Tonight (`read.ts`) and for the alert's message
// (`alert-text.ts`).
import { ACCESS_REMOVED_REASON } from './account-removed'
import { ACCESS_REFUSED_REASON } from './capture-stop-rule'

/**
 * - `charged`: a card of the payment was charged, and Restro gives it back in full.
 * - `charged_pos`: the same, but the account the card was charged at is over for Restro, so it can
 *   only try; or Restro lost its access otherwise and guests cannot pay in the app again yet.
 * - `late`: the payment ended with its card not charged, and the provider said later that it was.
 * - `late_shared`: the same of at least one card of a shared payment;
 * - `booking`, `booking_twice`, `booking_deleted`: the same of a booking's prepayment.
 * - `access_refused`: no card was charged, the provider refused Restro's access.
 * - `access_removed`: no card was charged, and guests cannot pay in the app: the venue removed
 *   Restro at its account, or the app takes no payment now.
 * - `not_charged`: no card was charged, for any other reason.
 */
export type CheckFailedCase =
  | 'charged'
  | 'charged_pos'
  | LateCase
  | 'access_refused'
  | 'access_removed'
  | 'not_charged'

/**
 * The cases of a payment whose provider said only after its end that a card was charged. A booking's
 * prepayment has its own: `booking`; `booking_twice` where the prepayment was paid another way too;
 * `booking_deleted` where the booking is gone, so the money cannot be recorded on it.
 */
export type LateCase = 'late' | 'late_shared' | 'booking' | 'booking_twice' | 'booking_deleted'

/** What the words need to know of a payment that had a card charged, as it is now (`paymentsWithChargedCard`). */
export interface ChargedCard {
  /** The account a card of it was charged at is over for Restro (`accessRemovedAt`, D213). */
  readonly accountRemoved: boolean
  /**
   * The venue connected an account after the payment started, and guests can pay with it
   * (`payingOffer`). It may be another account than the card's.
   */
  readonly guestsCanPayAgain: boolean
}

/**
 * The case of one alert. What the provider said late wins (`late`, `chargedAfterNotCharged`): a person
 * has to refund it. Then a charged card wins over the reason the alert keeps, and it is the charge
 * that counts, never the state of its refund. While the card's own account is over for Restro, the
 * words never promise its refund, whatever reason the alert keeps and wherever guests can pay now.
 * After any other loss of access they do again once guests can pay in the app. While they cannot
 * (`canPayNow`), no case says that they can.
 */
export function checkFailedCase(
  details: Readonly<Record<string, unknown>>,
  cardCharged: ChargedCard | undefined,
  late: LateCase | undefined,
  canPayNow: boolean,
): CheckFailedCase {
  if (late !== undefined) return late
  const refused = details.reason === ACCESS_REFUSED_REASON
  const removed = details.reason === ACCESS_REMOVED_REASON
  if (cardCharged !== undefined) {
    const { accountRemoved, guestsCanPayAgain } = cardCharged
    return accountRemoved || !canPayNow || ((refused || removed) && !guestsCanPayAgain)
      ? 'charged_pos'
      : 'charged'
  }
  if (refused) return 'access_refused'
  return removed || !canPayNow ? 'access_removed' : 'not_charged'
}
