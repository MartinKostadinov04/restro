// The fixed word lists of the services contract (services.ts): pay methods, receipt
// actions and the statuses of a bill line and a waiter request. They live in a file of their own
// with no imports, so the interface strings (strings.ts) can be keyed by them without a cycle
// (services.ts reaches strings.ts through money.ts). Import them from `./services`.

/** What the kitchen has done with one bill line. */
export const BILL_LINE_STATUSES = ['received', 'preparing', 'served', 'cancelled'] as const

/** One bill line status. */
export type BillLineStatus = (typeof BILL_LINE_STATUSES)[number]

/** Where a waiter request stands. Only `on_the_way` may be shown as "on the way". */
export const REQUEST_STATUSES = [
  'sent',
  'accepted',
  'on_the_way',
  'done',
  'cancelled',
  'rejected',
] as const

/** One request status. */
export type RequestStatus = (typeof REQUEST_STATUSES)[number]

/**
 * The reasons a guest command is refused that a face words (the shell's `refusals` strings). A
 * code not listed here is worded as a general "That didn't work".
 */
export const GUEST_REFUSAL_CODES = [
  /** The line changed under the guest (another phone): the fresh order is drawn. */
  'order_changed',
  /** The line is held by a payment: it can't be changed or removed. */
  'line_held',
  /** The Undo of a removed line has closed. */
  'undo_expired',
  /** The order holds as many lines as it may. */
  'order_full',
  /** A line holds as many as it may. */
  'quantity_limit',
  /** The tap is too old to apply (the phone was offline). */
  'stale_action',
  /** The table edits its order too fast: wait a moment. */
  'rate_limited',
  /** The table is not open for phones. */
  'table_not_open',
  /** Call a waiter: the venue has not switched the service on. */
  'calls_off',
  /** Call a waiter: the venue's list does not hold the kind asked for. */
  'kind_not_offered',
  /** The table's code is no longer its code: scan the table's code again. */
  'code_retired',
  /** The phone must be located first (#76): the face shows the consent screen. */
  'location_needed',
  /** The phone could not be confirmed at the venue (#76): Call a waiter or Cancel. */
  'location_failed',
  /** Turnstile's check at Send failed (#76). */
  'human_check',
  /** Send (#77): ordering is paused at the table, its bar or the venue. */
  'ordering_paused',
  /** Send (#82): the venue's night is not open for phones: before opening, after last orders. */
  'ordering_closed',
  /** Send: the table's menu is not published, so nothing can be priced. */
  'menu_unavailable',
  /** Send: nothing on the order to send. */
  'order_empty',
  /** Send: an item is gone, not orderable or sold out (`subjectId` names it); the order stays. */
  'item_unavailable',
  /**
   * Send (#78): a note or options the POS doesn't take to the ticket, or an item that must have
   * options there (`subjectId` names it): order it from the waiter.
   */
  'order_from_waiter',
  /** Send (#78): the table has no POS bill and only a waiter opens one. */
  'needs_first_item',
  /** Send (#78): the same sent order went in the last 15 minutes (`subjectId` names it); ask first. */
  'duplicate_order',
  /** Send (#78): past the venue's pace; the table pauses for "ask your waiter". */
  'guard_tripped',
  /**
   * Send (#78, D118): the order is over the venue's cap for phone orders; the table pauses and the
   * waiter takes it. Never "send fewer items": the table is paused already, so any later Send is
   * refused until staff resume it.
   */
  'over_phone_limit',
  /** Pay (#110, D127): paying in the app is not offered here: "Ask your waiter to pay." */
  'paying_not_offered',
  /** Pay: card payments are paused while ordering goes on. */
  'paying_paused',
  /** Pay: a picked line is already in some phone's payment. */
  'being_paid',
  /** Pay: the bill changed since the phone opened it; the fresh bill is drawn. */
  'bill_changed',
  /**
   * Pay (#542, log 1.8): a picked line, or "The whole bill", is on a member table of the linked
   * group whose bill did not read well now; it waits until that table reads again.
   */
  'table_not_read',
  /** Pay: below the venue's smallest card payment. */
  'below_minimum',
  /** Pay: part of a line, a part-paid bill or a whole-bill discount: the waiter splits it. */
  'ask_waiter_to_split',
  /** Pay: Turnstile's check failed. */
  'turnstile',
  /** Pay: the table's sitting ended. */
  'sitting_ended',
  /** Pay: three payments are already open at this table (D127): others are paying; try again. */
  'table_busy',
  /** Cancel: the hold is already made, the payment is being processed. */
  'too_late',
  /** Pay: the payment named by the phone's handle is not known. */
  'unknown_payment',
  /** Pay or Send (#113): a tip where the POS cannot record one. */
  'tip_not_offered',
  /**
   * Split the amount (D160 2.8): sharing a bill is not offered here, because the table's POS does
   * not close one bill with several card payments, or guests here pay before they order.
   */
  'share_not_offered',
  /**
   * Pay or Split the amount (D180): the party prepaid, and paying this would leave its open lines
   * worth less than what it prepaid. The waiter brings the bill and deducts the prepayment.
   */
  'prepayment_reserved',
  /** Send (D222): a price is no longer the one the guest saw; the answer lists every such item. */
  'price_changed',
  /** Send (D222): a page opened before the phone said its prices; it has to be reloaded. */
  'page_outdated',
  /** Split the amount: the share is no longer taking parts (covered, or let go). */
  'share_over',
  /** Split the amount: nothing is left to claim, the others' parts take the whole amount. */
  'share_covered',
  /** Split the amount: the part asked for is above what is left of the shared amount. */
  'above_share',
  /** Split the amount: the part would leave the others a rest nobody could pay. */
  'rest_below_minimum',
  /** Not available yet. */
  'not_built',
] as const

/** One of the refusal codes a face words. */
export type GuestRefusalCode = (typeof GUEST_REFUSAL_CODES)[number]

/**
 * The states of a payment a paying phone sees (the database's, D127; design §4). `captured` is
 * paid; `released` and the unfinished ones are worded by `payScreen` (paying.ts). `not_charged` and
 * `outcome_unknown` end a payment whose venue removed Restro at the provider (D213): neither is paid,
 * and neither says the card's hold was let go.
 */
export const PAYMENT_STATES = [
  'requested',
  'priced',
  'awaiting_guest',
  'held',
  'queued',
  'isolated',
  'entered',
  'checked',
  'closed',
  'cancelling',
  'captured',
  'released',
  'unconfirmed',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/** One state of a payment. */
export type PaymentState = (typeof PAYMENT_STATES)[number]

/**
 * The states of one guest's own part of a group payment (its hold, D160 §3): `requested` until the
 * provider has it, `awaiting_guest` while this phone confirms the card, `held` once the card is
 * authorised, `releasing` while it is being let go, then the final states. `captured` is paid;
 * `not_charged` and `outcome_unknown` mean for one card what they mean for a payment (D213).
 */
export const SHARE_HOLD_STATES = [
  'requested',
  'awaiting_guest',
  'held',
  'releasing',
  'released',
  'captured',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/**
 * How a guest's money stands when card payments stopped before their payment was settled (#1290),
 * as the server says it: `checking` while nobody can say that nothing was charged; `uncharged` once
 * Restro will never charge it; `uncharged_held` the same where a hold was made, which the bank may
 * still show as pending. An answer without one leaves the phone's screens as they are.
 */
export const PAYMENT_STOPS = ['checking', 'uncharged', 'uncharged_held'] as const

/** One way a stopped payment stands. */
export type PaymentStop = (typeof PAYMENT_STOPS)[number]

/** The same for one guest's part of a group payment: `charged` was taken before the rest stopped. */
export const SHARE_HOLD_STOPS = [...PAYMENT_STOPS, 'charged'] as const

/** One way a guest's part of a stopped group payment stands. */
export type ShareHoldStop = (typeof SHARE_HOLD_STOPS)[number]

/** The same for the whole table, which names nobody's card. */
export const SHARE_STOPS = ['checking', 'uncharged'] as const

/** One way a stopped group payment stands for the whole table. */
export type ShareStop = (typeof SHARE_STOPS)[number]

/**
 * The same for a booking's prepayment, which waits until card payments work again (D214): not
 * confirmed yet, held and not taken, or being checked. Never "nothing was charged".
 */
export const PREPAYMENT_STOPS = ['paused', 'held', 'checking'] as const

/** One way a booking's prepayment stands while card payments are stopped. */
export type PrepaymentStop = (typeof PREPAYMENT_STOPS)[number]

/** One state of a hold. */
export type ShareHoldState = (typeof SHARE_HOLD_STATES)[number]

/**
 * How a group payment, or one guest's part of it, ended before the bill was paid (the words are
 * `strings.services.paying.share`): the time ran out, staff cancelled it, this guest took their
 * part back, or the bill changed under it, each with nothing charged; or (`refunded`, D202, #1068)
 * it ended after some cards were taken, and each is being refunded in full; or (`not_charged`,
 * D213) Restro lost access to the venue's payment account before the card was charged; or
 * (`refund_failed`, #1290) this guest's own card was charged and could not be refunded; or
 * (`refund_unknown`, #1290) nobody knows whether it was refunded; or (`paying_paused`, #1290) card
 * payments stopped first. `other` carries no reason of its own.
 */
export const SHARE_ENDS = [
  'expired',
  'cancelled',
  'withdrawn',
  'bill_changed',
  'refunded',
  'refund_failed',
  'refund_unknown',
  'not_charged',
  'paying_paused',
  'other',
] as const

/** One way a group payment ended before the bill was paid. */
export type ShareEnd = (typeof SHARE_ENDS)[number]

/**
 * How far the card had come when a new price stopped a payment before ordering (#1479): no card form
 * was open yet; one was; or the card held the amount, which was let go.
 */
export const PRICE_STOP_CARDS = ['unopened', 'opened', 'held'] as const

/** One way the card of a payment stopped for a new price stood. */
export type PriceStopCard = (typeof PRICE_STOP_CARDS)[number]

/** How a payment ended with nothing charged (the words are `strings.services.paying.ended`). */
export const PAY_ENDS = [
  'busy',
  'paying_paused',
  'check_failed',
  'isolate_refused',
  'no_receipt',
  'expired',
  'cancelled',
  /** Pay-first (#113): the sent order could not be entered, or an item ran out. */
  'enter_refused',
  'item_unavailable',
  /** Pay-first: an item's price changed before the order went in (#1482, #1479). */
  'price_changed',
  /** Released after the pricing: below the venue's smallest card payment (words carry the amount). */
  'below_minimum',
  /** Pay-first: the sent order reached the till and the manager ended it "No receipt" (Martin 10-29). */
  'pay_first_unpaid',
  /** Pay-first: the same, where Restro lost access to the venue's payment account first (D213). */
  'pay_first_access_lost',
  /** Paying was switched off at the venue while the payment waited. */
  'paying_off',
  'other',
] as const

/** One way a payment ended with nothing charged. */
export type PayEnd = (typeof PAY_ENDS)[number]
