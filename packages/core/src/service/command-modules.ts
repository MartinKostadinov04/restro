// The module each service command belongs to (D155, #461, K12a): a command of a module the venue
// has switched off is refused `module_off` (the engine, under the venue's lock), so a saved link or
// an old screen cannot work a module that is off. The record names every command, so a new command
// is classified where it is added: the type check fails until it is.
//
// Never refused, whatever the switch:
// - null: the menu's and the venue's own commands (table codes, staff and roles, the floor reading),
//   and those shared by modules (alerts, push, the payment account, and `settings.ordering_set`,
//   the one writer of the venue's hours and closed nights, which Reservations reads too);
// - the money already moving: a payment's, a share's and a prepayment's own steps, its refunds and
//   their follow-up, a captured prepayment's receipt, and a guest's return from or cancel of a payment already
//   started. Switching off deletes nothing, and money in
//   flight must still land where it belongs;
// - every command from the worker (the engine skips the check for that origin): its steps finish
//   what was started before the switch (a sent order's way to the POS, a lapse, a night's end).

import type { VenueModule } from '../modules'
import { ACCESS_WAIT_COMMANDS } from './access-wait'
import { CAPTURE_STOPPED_COMMANDS } from './capture-stopped'
import type { ServiceCommandType } from './commands'
import { SHARE_COMMANDS } from './group-payment'
import { HELD_REFUND_COMMANDS } from './held-refund'
import { PAY_FIRST_COMMANDS } from './pay-first'
import { PAY_ROUTE_COMMANDS } from './pay-route'
import { ACCOUNT_GONE_COMMANDS } from './payment-account-gone'
import { LINES_BACK_COMMANDS } from './payment-lines-back'
import { REFUND_ANSWER_COMMANDS } from './refund-answers'
import { RESERVATION_COMMANDS } from './reservations/commands'
import { PREPAYMENT_RECEIPT_COMMANDS } from './reservations/prepayment-receipt'
import { SENT_ORDER_COMMANDS } from './sent-order'
import { SONG_COMMANDS } from './songs/commands'

type Classified = VenueModule | null

/** Every command of a group in one module. */
function allIn<K extends string>(
  group: Readonly<Record<K, unknown>>,
  module: Classified,
): Record<K, Classified> {
  return Object.fromEntries(Object.keys(group).map((type) => [type, module])) as Record<
    K,
    Classified
  >
}

/** The module of each command; null for a command no module switch refuses. */
export const COMMAND_MODULES = {
  // Ordering: the table's order and Send, paying from the phone, the waiter call, tables open for
  // phones, pauses, sent orders, the bill's receipt, and Ordering's Settings.
  'order.add': 'ordering',
  'order.change': 'ordering',
  'order.remove': 'ordering',
  'order.undo': 'ordering',
  'order.restore': 'ordering',
  'order.tidy': 'ordering',
  'order.send': 'ordering',
  'pay.start': 'ordering',
  'pay.returned': null,
  'pay.cancel': null,
  'share.start': 'ordering',
  // A share's own steps are money moving (below); taking a new share is ordering's.
  ...allIn(SHARE_COMMANDS, null),
  'share.hold': 'ordering',
  'waiter.call': 'ordering',
  'waiter_call.done': 'ordering',
  'waiter_call.undone': 'ordering',
  'waiter_call.lapse': 'ordering',
  'table.open': 'ordering',
  'table.close': 'ordering',
  'table.new_guests': 'ordering',
  'tables.open_all': 'ordering',
  'tables.undo_open_all': 'ordering',
  'tables.close_all': 'ordering',
  'table.mark_payment': 'ordering',
  // The Table manager's tags (D194): every venue's tables, whatever its modules. Payment is refused
  // by the command itself while Ordering is off, as `table.mark_payment` is here.
  'table.set_tag': null,
  'tables.remove_gone': null,
  'table.link': null,
  'table.resume': 'ordering',
  'ordering.pause': 'ordering',
  'ordering.lift': 'ordering',
  'ordering.undo_pause': 'ordering',
  'sent_order.answer': 'ordering',
  ...allIn(SENT_ORDER_COMMANDS, 'ordering'),
  'receipt.brought': 'ordering',
  'receipt.unbrought': 'ordering',
  'settings.ordering_set': null,
  'settings.alerts_set': 'ordering',
  'settings.paying_set': 'ordering',
  'pay_first.set': 'ordering',
  'hours.close_tables': 'ordering',
  'hours.pre_opening_alert': 'ordering',
  // The menu's own notice (D191): the menu is every venue's, whatever its modules.
  'menu.changed_a_lot': null,
  'reading.record': 'ordering',
  // The end of a call Restro already made: it gives the table's slot back whatever is switched off.
  'bill.close_ended': null,
  'payment.bill_left': null,
  'connection.pause': 'ordering',
  'connections.paused_together': 'ordering',
  'pause.transition': 'ordering',
  sweep: 'ordering',
  'paying.breaker': 'ordering',
  'paying.permission_missing': null,
  'paying.call_refused': null,
  'paying.refund_key': null,

  // Reservations: the book, the door, the plan, the guests, prepayments, and their Settings.
  ...allIn(RESERVATION_COMMANDS, 'reservations'),
  // A prepayment's own steps are money moving (its hold, check, settle, capture, cancel, warning).
  'prepayment.hold_created': null,
  'prepayment.check': null,
  'prepayment.cancel': null,
  'prepayment.hold_unknown': null,
  'prepayment.settle': null,
  'prepayment.account_gone': null,
  'prepayment.captured': null,
  'prepayment.warn': null,
  'prepayment.stuck': null,
  // Closing an unresolved prepayment ends money in flight: it must work with reservations off too,
  // or the venue could be neither archived nor disconnected from its provider (#661).
  'reservation.prepayment_close_unresolved': null,

  // Song requests (#521; D162 to D171): the guest's ask, their second ask and their withdrawal, the
  // DJ's taps on the queue and on the greetings, the door, the size of the awaiting-play set, and
  // the venue's song settings and prices. The worker's own ticks of a night stay with the module,
  // as ordering's sweep does: they finish the night the venue asked for, and naming them keeps the
  // record honest about which module each command belongs to.
  ...allIn(SONG_COMMANDS, 'song_requests'),
  // The ones that answer the provider are money already moving: a hold made, read, taken after the
  // DJ marked a song played, or let go, must land wherever the switch stands by then. A venue that
  // switches song requests off mid-night still has every hold of that night ended properly (#523).
  'songs.hold_created': null,
  'songs.hold_checked': null,
  'songs.hold_unknown': null,
  'songs.capture_hold': null,
  'songs.release_hold': null,
  'songs.account_gone': null,
  // The last look before the money is taken (#1241), and the team's alarm on a hold that is not let
  // go (#1233): both belong to money already moving.
  'songs.hold_due': null,
  'songs.hold_stuck': null,
  // The team's tripwire on a hold the provider refused over the guest's email (#915): it belongs to
  // the same refused call, and a venue that switched song requests off mid-night must not hide a
  // defect of ours from Restro.
  'songs.hold_email_refused': null,
  // The payment recovery's own alarm (#1050): money in flight at every module, so never refused.
  'payment_recovery.failing': null,
  'payment_recovery.recovered': null,

  // The money already moving: never refused.
  ...allIn(PAY_ROUTE_COMMANDS, null),
  ...allIn(ACCOUNT_GONE_COMMANDS, null),
  ...allIn(LINES_BACK_COMMANDS, null),
  ...allIn(CAPTURE_STOPPED_COMMANDS, null),
  ...allIn(ACCESS_WAIT_COMMANDS, null),
  ...allIn(HELD_REFUND_COMMANDS, null),
  ...allIn(PAY_FIRST_COMMANDS, null),
  // A captured prepayment's receipt (Tonight's till to-do or the POS's): its money has landed.
  ...allIn(PREPAYMENT_RECEIPT_COMMANDS, null),
  'payment.storno_done': null,
  'payment.storno_undo': null,
  'payment.refund_failed_seen': null,
  'payment.refund_failed_seen_undo': null,
  ...allIn(REFUND_ANSWER_COMMANDS, null),
  'payment.refund_line': null,
  'payment.refund_sent': null,
  'payment.observe': null,
  'payment.price': null,
  'payment.hold_created': null,
  'payment.check': null,
  'payment.settle': null,
  'payment.hold_unknown': null,
  'payment.step': null,

  // The menu's, the venue's, and what modules share.
  'sold_out.mark': null,
  'notice.record': null,
  'table_code.reissue': null,
  'table_code.reveal': null,
  'floor.table_vanished': null,
  'floor.table_returned': null,
  'floor.archive_gone': null,
  'floor.tables_new': null,
  'floor.tables_gone': null,
  'alert.done': null,
  'alert.delivered': null,
  'alert.suppressed': null,
  'alerts.sync_pauses': null,
  'push.subscribe': null,
  'push.revoke': null,
  'push.expire': null,
  'telegram.link': null,
  'payment_account.connect': null,
  'payment_account.return': null,
  'payment_account.disconnect': null,
  'payment_account.tick': null,
  'payment_account.started': null,
  'payment_account.observed': null,
  'payment_account.lost': null,
  'payment_account.domain': null,
  'payment_account.platform': null,
  'payment_account.watched': null,
  'payment_account.refund_route_on': null,
  'role.reset': null,
  'role.archive': null,
  'role.save': null,
  'role.duplicate': null,
  'staff.add': null,
  'staff.rename': null,
  'staff.assign': null,
  'staff.unassign': null,
  'staff.archive': null,
  'staff.link_account': null,
  'staff.give_role': null,
  'staff.end_role': null,
  'staff.link_telegram': null,
  'pin.reset': null,
  'pin.reset_many': null,
  'pin.reveal': null,
  'device.revoke': null,
  'device.code_issue': null,
  'device.code_cancel': null,
  'device.set_role': null,
  'device.code_try': null,
  'device.pair': null,
  'phone.code_issue': null,
  'phone.code_cancel': null,
  'phone.end': null,
  'phone.code_try': null,
  'phone.save': null,
  'service_day.close': null,
  'service_day.report_sent': null,
} as const satisfies Record<ServiceCommandType, Classified>
