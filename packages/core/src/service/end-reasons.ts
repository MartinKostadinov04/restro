/**
 * Why a card payment ended (#1290, 7B): every reason core itself writes for one, by kind of payment. A
 * song's and a greeting's are `SONG_MONEY_REASONS`, and the provider's own refusal codes are
 * `PAYMENT_REFUSAL_CODES`. The screens keep one entry per code, so a new one here does not compile
 * until it has its words, or is named there with why it has none.
 */

/** Why the POS did not move a table's items to a payment table (`payment.isolated`). */
export const ISOLATE_REFUSAL_REASONS = [
  'bill_changed',
  'ask_waiter_to_split',
  'busy',
  'isolate_refused',
] as const
export type IsolateRefusalReason = (typeof ISOLATE_REFUSAL_REASONS)[number]

/** Why the POS did not take a pay-first order (`payment.entered`). */
export const ENTER_REFUSAL_REASONS = ['busy', 'item_unavailable', 'enter_refused'] as const
export type EnterRefusalReason = (typeof ENTER_REFUSAL_REASONS)[number]

/** Why a table's payment, or one card of a group payment, ended or got stuck. */
export const PAYMENT_END_REASONS = [
  'cancelled',
  'expired',
  'withdrawn',
  'below_minimum',
  'paying_not_offered',
  'paying_paused',
  'hold_refused',
  'capture_refused',
  'access_refused',
  'access_removed',
  'access_removed_on_till',
  'check_failed',
  'bill_changed',
  'ask_waiter_to_split',
  'busy',
  'isolate_refused',
  'item_unavailable',
  'enter_refused',
  'enter_unknown',
  'entered_check_failed',
  'close_unknown',
  'close_refused',
  'lines_not_back',
  'stranded',
  'no_receipt',
  'not_on_till',
  'share_refunded',
  'share_short',
] as const
export type PaymentEndReason = (typeof PAYMENT_END_REASONS)[number]

/** Why a booking's prepayment was never held, let go, or not taken. */
export const PREPAYMENT_END_REASONS = [
  'below_minimum',
  'paying_not_offered',
  'paying_paused',
  'prepayments_closed',
  'hold_refused',
  'expired',
  'hold_expired',
  'capture_refused',
  'access_removed',
  /** Paid another way: the hold lets go under that way's name (`RESERVATION_PREPAY_METHODS`). */
  'paid_cash',
  'paid_card',
  'paid_bank_transfer',
  /** The amount changed, or the guest was sent another link. */
  'changed',
  /** The booking itself ended (its status), or was deleted. */
  'cancelled',
  'declined',
  'no_show',
  'not_seated',
  'finished',
  'deleted',
] as const
export type PrepaymentEndReason = (typeof PREPAYMENT_END_REASONS)[number]
