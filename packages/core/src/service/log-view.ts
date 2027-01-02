// How the Log screen groups and hides the kinds of `LOG_KINDS` (#86; plan
// `docs/deliverables/2026-10-27-tonight-log-plan.md` §3, §5). Pure data: no I/O.
//
// Every kind is in exactly one place: one of the four filter groups, or hidden. A kind added to
// `LOG_KINDS` without a place here is a type error (`satisfies Record<LogKind, ...>`) and a failing
// test, so the Log never shows "Something happened (kind)".

import { LOG_KINDS, type LogKind } from './log'

/** The Log's "Kind" filter, apart from "All" (plan §3). */
export const LOG_GROUPS = ['orders', 'money', 'pauses', 'settings'] as const

/** One group of the filter. */
export type LogGroup = (typeof LOG_GROUPS)[number]

/** Where each kind belongs; `null` never shows (D120: only the Restro team sees such entries). */
export const LOG_KIND_GROUP = {
  'sitting.opened': 'orders',
  'sitting.ended': 'orders',
  'sent_order.state': 'orders',
  'sent_order.landed_late': 'orders',
  'bill.closed': 'orders',
  'bill.left_open': 'orders',
  'waiter_call.called': 'orders',
  'waiter_call.done': 'orders',
  'waiter_call.lapsed': 'orders',
  // Handled-like staff work at a table (the Money filter holds the payment's own kinds).
  'receipt.brought': 'orders',
  'service_day.closed': 'orders',
  'payment.state': 'money',
  'payment.answered': 'money',
  'payment.late_answer': 'money',
  'payment.refund_seen': 'money',
  'payment.refund_requested': 'money',
  'payment.refund_sent': 'money',
  'payment.storno': 'money',
  'payment.refund_failed_seen': 'money',
  'payment.refund_unknown': 'money',
  'payment.refund_answered': 'money',
  'payment.no_receipt': 'money',
  'payment.dispute': 'money',
  'pause.started': 'pauses',
  'pause.lifted': 'pauses',
  'alert.raised': 'pauses',
  'alert.done': 'pauses',
  'alert.cleared': 'pauses',
  'guard.tripped': 'pauses',
  'paying.stopped': 'pauses',
  'settings.changed': 'settings',
  // Access to the venue's payment account gone (#1290), beside the connect and the disconnect.
  'payment_account.removed': 'settings',
  'role.changed': 'settings',
  'assignment.changed': 'settings',
  'staff.changed': 'settings',
  'pin.changed': 'settings',
  'pin.revealed': 'settings',
  'device.changed': 'settings',
  'table_code.reissued': 'settings',
  'table_code.revealed': 'settings',
  // Reservations (#323). The night's own moves sit with the orders, because that is what they are:
  // work done at the venue tonight. What outlives the night — the plan, the spots, the settings and
  // the guest records — sits with the settings, where every other settings change is. No fifth
  // filter is added here: the Log screen is #86's, and a reservations filter of its own is that
  // screen's ticket to add, not this one's.
  'reservation.created': 'orders',
  'reservation.changed': 'orders',
  'reservation.status': 'orders',
  'reservation.spots': 'orders',
  'reservation.restored': 'orders',
  'reservation.pay_rule': 'orders',
  'reservation.prepayment': 'money',
  'prepayment.receipt': 'money',
  'reservation.money': 'money',
  'night.closed': 'orders',
  'plan.changed': 'settings',
  'spot.changed': 'settings',
  'reservation_settings.changed': 'settings',
  'guest.changed': 'settings',
  'guest.erased': 'settings',
  // The worker's sweep of the parties nobody seated. Shown: on a night nobody closed by hand it is
  // the only line that says why the waiting list was closed off, and the hidden kinds are the
  // engine's own bookkeeping (D120), which this is not.
  'night.swept': 'orders',
  // An item marked sold out where orders are reviewed, and a mark taken off (D147, #437):
  // shown with the orders, which is where it was made and what it changes.
  'sold_out.marked': 'orders',
  'sold_out.cleared': 'orders',
  // A lease changing hands is the engine's bookkeeping, not something that happened at the venue.
  'lease.taken_over': null,
  // A hold read that said nothing: the route's own count of its tries. A manager's alert says what
  // came of it, and six identical lines would say nothing more.
  'payment.hold_unread': null,
  // A group payment's holds, one line per guest's card (#543): the payment's own steps say what the
  // table sees, and the guest screens' ticket words the holds where staff need them.
  'payment.hold': null,
  // What a reading said of the items a stopped payment left on its payment table (#1290): no words.
  'payment.lines_checked': null,
  // That a late charge was given back in full (#1290): kept for the booking it is of, no words.
  'payment.late_charge_returned': null,
  // Why Restro could not end a payment, and that its team was told (#1290): the payment's own story.
  'payment.not_ended': 'money',
  'payment.team_told': 'money',
  // Song requests (#521; D162 to D171). Every one of them is shown: a venue that takes money for a
  // song has to be able to read what was asked, what each guest paid and how it ended.
  //
  // Only the money line itself goes under *money*, as a reservation's does (its prepayment and its
  // money are there, while the booking being made is not). The rest is under *orders*, which is
  // where the asking and the DJ's own work belong — his taps are the night's work, like a waiter's.
  // The door is under *pauses*, with the ordering pause it reuses (D171: the door is not a
  // permission of its own either), and the settings and prices under *settings*.
  'song_request.asked': 'orders',
  'song_request.supported': 'orders',
  'song_request.status': 'orders',
  'song_request.money': 'money',
  // The dispute's own record sits with the request's other lines, which the person answering reads
  // it beside (#530).
  'song_request.report': 'orders',
  'songs.door': 'pauses',
  'songs.night_end': 'orders',
  'song_settings.changed': 'settings',
  // Restro's team entering, and what it changed (D211): both under the venue's set-up.
  'restro.entered': 'settings',
  'restro.changed': 'settings',
  'restro.venue_created': 'settings',
  'restro.venue_deleted': 'settings',
  'restro.venue_restored': 'settings',
} as const satisfies Record<LogKind, LogGroup | null>

/** The kinds the venue sees, in `LOG_KINDS` order. */
export const SHOWN_LOG_KINDS: readonly LogKind[] = (Object.keys(LOG_KINDS) as LogKind[]).filter(
  (kind) => LOG_KIND_GROUP[kind] !== null,
)

/** The kinds a filter shows; all the shown kinds for no group. */
export function logKindsOf(group: LogGroup | null): readonly LogKind[] {
  return group === null
    ? SHOWN_LOG_KINDS
    : SHOWN_LOG_KINDS.filter((kind) => LOG_KIND_GROUP[kind] === group)
}

/** True for a filter name. */
export function isLogGroup(value: unknown): value is LogGroup {
  return typeof value === 'string' && (LOG_GROUPS as readonly string[]).includes(value)
}
