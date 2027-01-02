// The permissions before D212, and who had each new one by them. Frozen: the product asks only the
// new list (`src/access`). What is left reads them to hold the conversion of the old roles to its
// word (the migration has run with it), and to seed test worlds the way the old editor named
// roles. Test code only; it goes with the old tables.
//
// Pure data: no I/O.

import type { PermissionKey } from '../../access'

/** The default roles of the old list, as the conversion knows them. */
export const DEFAULT_ROLE_KINDS = ['staff', 'manager', 'owner'] as const
export type DefaultRoleKind = (typeof DEFAULT_ROLE_KINDS)[number]

/** Every permission a command may need or a role may hold. */
export const PERMISSIONS = [
  /** Open, close, Open all, Close all, New guests. */
  'tables.open_close',
  /** Resume a paused table. */
  'tables.resume',
  /** Pause ordering, all bars or one. */
  'ordering.pause',
  /** Lift a staff pause. */
  'ordering.lift',
  /** Done on live alerts and waiter calls, money alerts included. */
  'alerts.answer',
  /** Mark and unmark sold out. */
  'sold_out',
  /** The Log. */
  'log.view',
  /** End-of-night sections 1–3, without tips. */
  'night.view',
  /** The whole end-of-night page, tips and CSV. */
  'night.view_full',
  /** Storno done, Mark as disputed, Dispute evidence. */
  'money.follow_up',
  // Reservations (D141, the lead's calls; ticket #323). Any role a venue makes can be given each
  // of them, and no role has one because of its name: there is no reservations-only account and
  // no job title anywhere in this list.
  /**
   * Working tonight's reservations: arrivals, walk-ins, the waiting list, the plan's taps, and
   * taking, copying, editing and cancelling a booking, whoever took it (D135 13.18).
   */
  'reservations.tonight',
  /**
   * The manager's acts on the booking book: delete another's, restore (D135), and put back what
   * the night's end marked (D138).
   */
  'reservations.manage',
  /** Set a reservation's pay rule (D136; ticket #334 uses it). */
  'reservations.pay_rule',
  /** Block and unblock a table (D137: a block is a reservation). */
  'reservations.block',
  /** Write a night that has passed, where the venue switched that on (D135). */
  'reservations.edit_past',
  /** End the night, with its preview and its open-bills warning (D138). */
  'reservations.end_night',
  /** Guards, limits, service hours, the pre-opening check. */
  'settings.guards',
  /** Re-issue table codes. */
  'settings.codes',
  /** Mark payment tables. */
  'settings.payment_tables',
  /** Alert recipients, the Telegram group. */
  'settings.alerts',
  /** Connect, reconnect and disconnect the venue's payment account; tick the owner's checks (D125 2.2). */
  'settings.connect_payments',
  /** Roles, staff, PINs, shared devices. */
  'settings.roles',
  /** The venue's reservation settings: the turn time, the past-nights switch, where the PIN falls. */
  'settings.reservations',
  /**
   * The venue's guest records (D140), erasing a guest among them. Settings-class on purpose: a PIN
   * on a shared device can never reach it, so erasing somebody always has a person's own sign-in
   * behind it (D141).
   */
  'settings.guests',
  // Song requests (D162 to D171; ticket #521). Two keys, and no third: opening and closing the
  // door to new requests is deliberately not one, because D171 reuses the roles that already hold
  // `ordering.pause` for it. As with the reservation keys, neither is a job title: a venue gives
  // `songs.queue` to the role its DJ signs in with, and that role holds nothing else, so a DJ
  // account can read the queue and never a bill.
  /**
   * The request queue: the play-marks and their undo, the one-tap refusals, approving and refusing
   * a greeting, and the size of the awaiting-play set (D164, D167, D168).
   */
  'songs.queue',
  /**
   * The venue's song-request settings and its prices (D171, D162). Settings-class on purpose: the
   * price is money, so a PIN on a shared device never reaches it.
   */
  'settings.songs',
] as const

/** One venue permission. */
export type Permission = (typeof PERMISSIONS)[number]

/** True for a key on the list. */
export function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value)
}

/**
 * A settings permission: it needs a person's own sign-in, so a PIN on a shared device never
 * unlocks it (D122 §7: a guessed PIN never reaches settings).
 */
export function isSettingsPermission(permission: Permission): boolean {
  return permission.startsWith('settings.')
}

/**
 * What staff hold: tables, pauses, alerts, sold out, the night's first sections (design §5) and
 * tonight's reservations — the arrivals, walk-ins and waiting list of whoever is on the floor.
 *
 * `sold_out` is staff’s because of D147: whoever reviews orders may mark an item sold out, and
 * at 01:00 that is the bartender holding the empty bottle, not a manager. It reaches a venue
 * that has never edited its Staff role; on an edited one the owner finds it unticked (#366).
 */
export const STAFF_PERMISSIONS: readonly Permission[] = [
  'tables.open_close',
  'tables.resume',
  'ordering.pause',
  'alerts.answer',
  'sold_out',
  'night.view',
  'reservations.tonight',
]

/**
 * The eight reservation permissions (D141; ticket #324): the six `reservations.*` keys and the two
 * settings keys nothing but reservations uses. Working the door is a permission, not a job title:
 * any role a venue makes can be given these, and no role holds one because of its name. The
 * default roles below carry the table of #324 — staff work tonight's reservations, a manager holds
 * all eight — and a venue that wants it otherwise ticks its own on the role itself (#366).
 */
const RESERVATION_PERMISSIONS: readonly Permission[] = [
  'reservations.tonight',
  'reservations.manage',
  'reservations.pay_rule',
  'reservations.block',
  'reservations.edit_past',
  'reservations.end_night',
  'settings.reservations',
  'settings.guests',
]

/**
 * The two song-request permissions (D171; ticket #521). The door is not among them on purpose:
 * D171 gives it to whoever already holds `ordering.pause`, so no new key stands for it. A manager
 * holds the queue by default, and the price stays the owner's; a venue that wants it otherwise
 * ticks its own on the role itself (#366).
 */
export const SONG_PERMISSIONS: readonly Permission[] = ['songs.queue', 'settings.songs']

/**
 * What a manager holds: everything staff hold, plus lifting a pause, the Log, the whole
 * night, money follow-ups and all eight reservation permissions — the booking book, the pay rule,
 * blocks, past nights, ending the night, and the two reservation settings. Those last two are the
 * one place a default role below the owner holds a settings key, so a manager needs their own
 * sign-in for them: a PIN on a shared device never reaches a settings permission (D141).
 *
 * Kept in the list's own order, each key once (`grantedPermissions`), so a hand-written duplicate
 * can't change what a role holds.
 */
const MANAGER_PERMISSIONS: readonly Permission[] = grantedPermissions([
  ...STAFF_PERMISSIONS,
  'ordering.lift',
  'log.view',
  'night.view_full',
  'money.follow_up',
  ...RESERVATION_PERMISSIONS,
  // #521: a manager works the request queue; the prices stay the owner's (`settings.songs`).
  'songs.queue',
])

/**
 * What each default role holds as Restro ships it, in these permissions (design §5's table; D122 §7;
 * #324 for the reservation keys); the owner holds every one. A role's row is made with the new
 * list's own version of it (`shippedRole`, which a test holds to this table). A venue may tick and
 * untick its Staff and Manager roles in place (Martin 11-09, #366), and what it chose stands: a
 * permission Restro adds later arrives unticked there and the editor marks it as new.
 */
export const DEFAULT_ROLE_PERMISSIONS: Readonly<Record<DefaultRoleKind, readonly Permission[]>> = {
  staff: STAFF_PERMISSIONS,
  manager: MANAGER_PERMISSIONS,
  owner: PERMISSIONS,
}

/**
 * The permissions a role's stored list grants: the keys on the list, in the list's order. A key
 * the code no longer knows grants nothing.
 */
export function grantedPermissions(stored: unknown): Permission[] {
  if (!Array.isArray(stored)) return []
  const held = new Set(stored.filter(isPermission))
  return PERMISSIONS.filter((permission) => held.has(permission))
}

/**
 * True when what a person holds at a venue is the Staff default role's rights or fewer, and not
 * none: the account a bar tablet signs in with (RR-O35, Martin 11-06: "a staff-only account"). An
 * owner or admin of the organisation holds every permission and a manager more than staff (the
 * money alerts and the tips, RR-92), so none of them is one; nor is an account with no role here.
 *
 * The ceiling is what Restro ships as staff, not what the venue's Staff role holds today (#366):
 * a venue that edits Staff to hold less still sets up its tablet, and one that edits it to hold
 * more cannot widen this door by doing so. Only tightens (D67).
 */
export function holdsStaffRightsOnly(held: Iterable<string>): boolean {
  const staff = new Set<string>(STAFF_PERMISSIONS)
  let any = false
  for (const permission of held) {
    if (!staff.has(permission)) return false
    any = true
  }
  return any
}

/**
 * What a DJ's own sign-in may hold (D171, #526): the song queue, and the ordering pause the door
 * to new requests reuses. A venue gives these to the role its DJ signs in with.
 */
const DJ_PERMISSIONS: readonly Permission[] = ['songs.queue', 'ordering.pause']

/**
 * True when what a person holds at a venue is the song queue and nothing beyond the DJ's own
 * rights (`DJ_PERMISSIONS`): "a DJ account sees the queue and never a bill" (#526). Such a sign-in
 * opens the DJ's screen and no other. A role with any other right, a manager's among them, is not
 * one, so the ceiling only ever tightens (D67).
 */
export function holdsSongRightsOnly(held: Iterable<string>): boolean {
  const allowed = new Set<string>(DJ_PERMISSIONS)
  let queue = false
  for (const permission of held) {
    if (!allowed.has(permission)) return false
    if (permission === 'songs.queue') queue = true
  }
  return queue
}

/**
 * Who has it today, before anything asks this list: what each person is converted by. It ends when
 * nothing reads the old permissions any more.
 */
export type TodayRule =
  /** The organisation's owner or admin. */
  | 'owner_or_admin'
  | 'owner_only'
  /** The organisation's owner or admin, or a venue's Owner: by the role's kind, never by its ticks. */
  | 'any_owner'
  /** Whoever holds something the shipped Staff role doesn't. */
  | 'beyond_staff'
  /** Whoever holds something, except a role that has the song queue and nothing past a DJ's rights. */
  | 'not_only_dj'
  /** Nobody can do it in the app yet. */
  | 'nobody'
  /** Restro's team. */
  | 'restro'
  | { readonly anyOf: readonly Permission[] }
  | { readonly allOf: readonly Permission[] }

/** Each permission of list version 1, and who had it before anything asked the list. */
export const TODAY: Partial<Record<PermissionKey, TodayRule>> = {
  'menu.see': 'beyond_staff',
  'menu.item_text': 'owner_or_admin',
  'menu.item_diet': 'owner_or_admin',
  'menu.item_options': 'owner_or_admin',
  'menu.item_translate': 'owner_or_admin',
  'menu.item_photo': 'owner_or_admin',
  'menu.item_name': 'owner_or_admin',
  'menu.item_price': 'owner_or_admin',
  'menu.item_tags': 'owner_or_admin',
  'menu.item_hide': 'owner_or_admin',
  'menu.item_sold_out': { anyOf: ['sold_out'] },
  'menu.item_place': 'owner_or_admin',
  'menu.item_add': 'owner_or_admin',
  'menu.item_delete': 'owner_or_admin',
  'menu.item_pay_rule': 'owner_or_admin',
  'menu.section_add': 'owner_or_admin',
  'menu.section_name': 'owner_or_admin',
  'menu.section_move': 'owner_or_admin',
  'menu.section_hide': 'owner_or_admin',
  'menu.section_layout': 'owner_or_admin',
  'menu.section_delete': 'owner_or_admin',
  'menu.tags_edit': 'owner_or_admin',
  'menu.attributes_edit': 'owner_or_admin',
  'menu.menu_edit': 'owner_or_admin',
  'menu.menu_delete': 'owner_or_admin',
  'menu.menu_live': 'owner_or_admin',
  'menu.menu_route': 'owner_or_admin',
  'menu.menu_copy': 'owner_or_admin',
  'menu.fill_from_file': 'owner_or_admin',
  'design.see': 'beyond_staff',
  'design.edit': 'owner_or_admin',
  'publish.see': 'beyond_staff',
  'publish.now': 'owner_or_admin',
  'publish.held': 'owner_or_admin',
  'publish.back': 'owner_or_admin',
  'publish.auto': 'owner_or_admin',
  'tables.see': 'beyond_staff',
  'tables.area_edit': 'owner_or_admin',
  'tables.area_delete': 'owner_or_admin',
  'tables.table_edit': 'owner_or_admin',
  'tables.table_delete': 'owner_or_admin',
  'tables.payment_table': { anyOf: ['settings.payment_tables'] },
  'tables.pos_tables': { anyOf: ['settings.payment_tables'] },
  'tables.pay_first': { anyOf: ['settings.payment_tables'] },
  'codes.see': 'owner_or_admin',
  'codes.create': 'owner_or_admin',
  'codes.replace': 'owner_or_admin',
  'tonight.see': 'not_only_dj',
  'tonight.bill_see': 'not_only_dj',
  'tonight.orders_see': 'not_only_dj',
  'tonight.table_open': { anyOf: ['tables.open_close'] },
  'tonight.table_all': { anyOf: ['tables.open_close'] },
  'tonight.new_guests': { anyOf: ['tables.open_close'] },
  'tonight.share_cancel': { anyOf: ['tables.open_close'] },
  'tonight.table_resume': { anyOf: ['tables.resume'] },
  'tonight.pause': { anyOf: ['ordering.pause'] },
  'tonight.pause_lift': { anyOf: ['ordering.lift'] },
  'calls.see': { anyOf: ['alerts.answer'] },
  'calls.answer': { anyOf: ['alerts.answer'] },
  'calls.alert_done': { anyOf: ['alerts.answer'] },
  'calls.order_found': { anyOf: ['alerts.answer'] },
  'calls.receipt': { anyOf: ['alerts.answer'] },
  'calls.receipt_number': { anyOf: ['alerts.answer'] },
  'calls.push': { anyOf: ['alerts.answer'] },
  'payments.todo_see': { anyOf: ['money.follow_up'] },
  'payments.see': { anyOf: ['night.view', 'night.view_full', 'log.view'] },
  'payments.find': { allOf: ['log.view', 'money.follow_up'] },
  'payments.refund_line': { anyOf: ['alerts.answer'] },
  'payments.storno': { anyOf: ['money.follow_up'] },
  'payments.answer': { anyOf: ['money.follow_up'] },
  'payments.dispute': { allOf: ['money.follow_up', 'night.view_full'] },
  'payments.alerts': 'any_owner',
  'records.log': { anyOf: ['log.view'] },
  'records.night': { anyOf: ['night.view', 'night.view_full'] },
  'records.past': { anyOf: ['night.view', 'night.view_full'] },
  'records.tips': { anyOf: ['night.view_full'] },
  'records.money': { allOf: ['money.follow_up', 'night.view_full'] },
  'records.download': { anyOf: ['night.view_full'] },
  'records.export': { allOf: ['log.view', 'night.view_full'] },
  'bookings.see': { anyOf: ['reservations.tonight'] },
  'bookings.take': { anyOf: ['reservations.tonight'] },
  'bookings.edit': { anyOf: ['reservations.tonight', 'reservations.manage'] },
  'bookings.cancel': { anyOf: ['reservations.tonight', 'reservations.manage'] },
  'bookings.online': { anyOf: ['reservations.tonight'] },
  'bookings.arrive': { anyOf: ['reservations.tonight'] },
  'bookings.no_show': { anyOf: ['reservations.tonight'] },
  'bookings.tables': { anyOf: ['reservations.tonight'] },
  'bookings.waiting': { anyOf: ['reservations.tonight'] },
  'bookings.delete_any': { allOf: ['reservations.tonight', 'reservations.manage'] },
  'bookings.put_back': { allOf: ['reservations.tonight', 'reservations.manage'] },
  'bookings.block': { anyOf: ['reservations.block'] },
  'bookings.past_night': { anyOf: ['reservations.edit_past'] },
  'bookings.end_night': { anyOf: ['reservations.end_night'] },
  'booking_money.rule': { anyOf: ['reservations.pay_rule'] },
  'booking_money.link': { anyOf: ['reservations.manage'] },
  'booking_money.cash': { anyOf: ['reservations.manage'] },
  'booking_money.record': { anyOf: ['reservations.pay_rule'] },
  'booking_money.till': { anyOf: ['reservations.tonight'] },
  'booking_money.close': { anyOf: ['settings.connect_payments'] },
  'guests.see': { anyOf: ['reservations.tonight'] },
  'guests.edit': { anyOf: ['reservations.tonight'] },
  'guests.notes_see': { anyOf: ['settings.guests'] },
  'guests.notes_edit': { anyOf: ['settings.guests'] },
  'guests.erase': { anyOf: ['settings.guests'] },
  'booking_settings.see': 'beyond_staff',
  'booking_settings.rules': { anyOf: ['settings.reservations'] },
  'booking_settings.plan': { anyOf: ['settings.reservations'] },
  'booking_settings.closed': { anyOf: ['settings.reservations'] },
  'booking_settings.online': { anyOf: ['settings.reservations'] },
  'booking_settings.prepay': { anyOf: ['settings.reservations'] },
  'booking_settings.pin': { anyOf: ['settings.reservations'] },
  'songs.see': { anyOf: ['songs.queue'] },
  'songs.play': { anyOf: ['songs.queue'] },
  'songs.refuse': { anyOf: ['songs.queue'] },
  'songs.greeting': { anyOf: ['songs.queue'] },
  'songs.door': { allOf: ['ordering.pause', 'songs.queue'] },
  'songs.waiting_size': { anyOf: ['songs.queue'] },
  'songs.settings': { anyOf: ['settings.songs'] },
  'songs.prices': { anyOf: ['settings.songs'] },
  'people.see': { anyOf: ['settings.roles'] },
  'people.edit': { anyOf: ['settings.roles'] },
  'people.give_role': { anyOf: ['settings.roles'] },
  'people.remove': { anyOf: ['settings.roles'] },
  'people.pin': { anyOf: ['settings.roles'] },
  'people.phone': { anyOf: ['settings.roles'] },
  'roles.see': { anyOf: ['settings.roles'] },
  'roles.edit': { anyOf: ['settings.roles'] },
  'devices.see': { anyOf: ['settings.roles'] },
  'devices.add': 'owner_only',
  'devices.remove': { anyOf: ['settings.roles'] },
  'venue.see': 'beyond_staff',
  'venue.order_rules': { anyOf: ['settings.guards'] },
  'venue.hours': { anyOf: ['settings.guards'] },
  'venue.alerts': { anyOf: ['settings.alerts'] },
  'venue.telegram': { anyOf: ['settings.alerts'] },
  'venue.features': 'owner_or_admin',
  'venue.name': 'owner_or_admin',
  'venue.offline': 'owner_or_admin',
  'venue.modules': 'owner_only',
  'account.see': 'beyond_staff',
  'account.connect': { anyOf: ['settings.connect_payments'] },
  'account.legal': { anyOf: ['settings.connect_payments'] },
  'account.minimum': { anyOf: ['settings.connect_payments'] },
  'account.pay_first': { anyOf: ['settings.connect_payments'] },
  'venue_pos.see': 'beyond_staff',
  'venue_pos.rules': 'owner_or_admin',
  'venue_pos.now': 'owner_or_admin',
  'org_people.see': 'owner_or_admin',
  'org_people.give': 'owner_or_admin',
  'styles.save': 'owner_or_admin',
  'styles.delete': 'owner_or_admin',
  'pos.edit': 'owner_or_admin',
  'pos.connect': 'owner_or_admin',
  'pos.remove': 'owner_or_admin',
  'pos.sync_all': 'owner_or_admin',
  'venues.create': 'owner_or_admin',
  'owner.venue_delete': 'owner_only',
  'owner.rename': 'owner_only',
  'owner.owners': 'nobody',
  'restro.refunds_on': 'restro',
  'restro.module_open': 'restro',
  'restro.pause_lift': 'restro',
  'restro.test_catalogue': 'restro',
}
