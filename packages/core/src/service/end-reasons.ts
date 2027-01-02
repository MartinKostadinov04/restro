/**
 * Why a card payment ended (#1290, 7B): every reason core itself writes for one, by kind of payment. A
 * song's and a greeting's are `SONG_MONEY_REASONS`. The screens keep one entry per code, so a new one
 * here does not compile until it has its words, or is named there with why it has none.
 */

/**
 * The provider's own refusal codes, stored as they came. The service imports no connector
 * (`no-outbound.test.ts`), so this is its own list; a test of the web app's server keeps it the same
 * as the contract's (`apps/web/src/server/tonight/payment-why.test.ts`).
 */
export const PROVIDER_REFUSAL_REASONS = [
  'amount_too_small',
  'amount_above_hold',
  'partial_not_supported',
  'not_held',
  'already_captured',
  'hold_expired',
  'capture_refused',
  'key_reused',
  'not_found',
  'access_lost',
  'account_restricted',
  'not_supported',
  'request_invalid',
  'amount_above_remaining',
  'not_eligible',
] as const
export type ProviderRefusalReason = (typeof PROVIDER_REFUSAL_REASONS)[number]

/**
 * Why an isolated payment's lines go back: a failed last check, or a capture refused before the
 * close (D202: the card was refused, the bill did not change, and the guest is told so). A group
 * payment short of one card that ran out of time or was cancelled (D202, #1068): `expired` or
 * `cancelled` where nothing was captured, `share_refunded` once every captured card's refund is
 * sent (`group-payment.ts`). `paying_paused`: Restro will never charge the payment
 * (`payment.end_stopped`, #1290). `access_refused`: the provider refused Restro's access when
 * the money was asked for, and not the card (#1290).
 */
export const UNDONE_REASONS: readonly string[] = [
  'check_failed',
  'capture_refused',
  'expired',
  'cancelled',
  'share_refunded',
  'paying_paused',
  'access_refused',
] satisfies readonly PaymentEndReason[]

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

/** The POS's price was not the one the guest saw, before the order went in (#1482). */
export const PRICE_CHANGED_REASON = 'price_changed'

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
  PRICE_CHANGED_REASON,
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
  'paid_twice',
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
  /** An earlier prepayment of the booking had ended and was charged after all (#1290). */
  'charged_before',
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
