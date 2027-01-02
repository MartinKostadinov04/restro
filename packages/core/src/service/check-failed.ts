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
 * - `access_refused`: no card was charged, the provider refused Restro's access.
 * - `access_removed`: no card was charged, the venue removed Restro at its account.
 * - `not_charged`: no card was charged, for any other reason.
 */
export type CheckFailedCase =
  | 'charged'
  | 'charged_pos'
  | 'late'
  | 'access_refused'
  | 'access_removed'
  | 'not_charged'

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
 * The case of one alert. A charged card wins over the reason the alert keeps, and it is the charge
 * that counts, never the state of its refund. While the card's own account is over for Restro, the
 * words never promise its refund, whatever reason the alert keeps and wherever guests can pay now.
 * After any other loss of access they do again once guests can pay in the app. `chargedLate`: the
 * payment is one of `chargedAfterNotCharged`.
 */
export function checkFailedCase(
  details: Readonly<Record<string, unknown>>,
  cardCharged: ChargedCard | undefined,
  chargedLate: boolean,
): CheckFailedCase {
  const refused = details.reason === ACCESS_REFUSED_REASON
  const removed = details.reason === ACCESS_REMOVED_REASON
  if (cardCharged !== undefined) {
    const { accountRemoved, guestsCanPayAgain } = cardCharged
    return accountRemoved || ((refused || removed) && !guestsCanPayAgain)
      ? 'charged_pos'
      : 'charged'
  }
  if (chargedLate) return 'late'
  if (refused) return 'access_refused'
  if (removed) return 'access_removed'
  return 'not_charged'
}
