// The declared record of every foreign key that points into a table the purge may erase, and how
// the purge answers for it (#522, generalising #521's `PAYMENT_NAMING_TABLES`; D67, D83).
//
// Why it is declared and not derived: a key with no answer aborts the whole transaction it falls
// in and erases nothing at all — for every organisation, until someone notices. #521 found exactly
// that in its own first draft. A `pg_constraint` query can list the keys but cannot tell a right
// answer from a missing one, because both right answers are correct and neither is in the schema:
// the referring rows are erased first, or the parent's deletion is guarded by a `not exists` on
// them. So the answers are written down here, and `tests/purge-service.test.ts` reads the keys out
// of Postgres and fails on one this record does not name, or one it names that Postgres no longer
// has. A guardrail only tightens (D67): the next table pointing into a purged one is a line here
// *and* a step that answers for it, never a line alone.
//
// The tables the purge may erase are those the purge role may DELETE from, and those it erases
// through a routine it may call (`ROUTINE_ERASED_TABLES` below: `auth_user`, #863).
//
// Keyed by `<referring table>.<constraint>`, as Postgres names them. The six answers:
//
//   children first    the referring rows are erased before the row they name.
//   guarded           the parent goes only while nothing refers to it (`not exists`).
//   set null          the key is `on delete set null`: Postgres answers for it.
//   cascade           the key is `on delete cascade`: the referring rows go with the parent.
//   same statement    both ends go in one `delete`, so the key is checked at its end.
//   no step names it  nothing erases or guards the referring rows: `KEYS_WITHOUT_A_STEP` below,
//                     empty since #706 answered the six #522 found, and meant to stay empty.

import { TILL_PURGED_KEY_ANSWERS } from '@restro/core/connectors/purge-keys'

/**
 * Every key into a purged table, by `<referring table>.<constraint>`, and its answer. The first
 * connector's own tables are named after its vendor, so their keys are declared one layer down,
 * in `core/src/connectors/purge-keys.ts`, and spread in here: the record is whole, and no file of
 * the worker spells the name (D67, the vendor-word test).
 */
export const PURGED_KEY_ANSWERS: Readonly<Record<string, string>> = {
  ...TILL_PURGED_KEY_ANSWERS,
  // `auth_user`, erased only by three routines: `restro.purge_device_accounts` (migration 0075,
  // #863), a purged venue's tablet accounts, `restro.purge_orphan_device_accounts` (migration
  // 0077, #935), the tablet accounts a refused pairing left behind, and
  // `restro.purge_phone_accounts` (migration 0106, #1280), the accounts of erased people's own
  // phones. Every key into it that is not CASCADE is one of all three routines' checks.
  'auth_account.auth_account_user_id_auth_user_id_fk':
    "cascade: the account's sign-in rows go with it",
  'auth_invitation.auth_invitation_inviter_id_auth_user_id_fk':
    'guarded: every routine keeps an account that invited anyone (`not exists`)',
  'auth_member.auth_member_user_id_auth_user_id_fk':
    "cascade: the account's member rows go with it (every routine keeps one that is a member of another organisation)",
  'auth_passkey.auth_passkey_user_id_auth_user_id_fk': "cascade: the account's passkeys go with it",
  'auth_session.auth_session_user_id_auth_user_id_fk': "cascade: the account's sessions go with it",
  'operators.operators_user_id_auth_user_id_fk':
    'guarded: every routine keeps an account that is an operator (`not exists`)',
  'push_subscriptions.push_subscriptions_user_id_auth_user_id_fk':
    'children first: `purge_device_accounts` erases the push subscriptions of exactly the accounts it then erases (#935); guarded too (`not exists`), and `purge_orphan_device_accounts` keeps an account with any; `purge_phone_accounts` erases those of its own organisation first and keeps an account with any other',
  'shared_devices.shared_devices_account_user_id_auth_user_id_fk':
    "children first: `purge_device_accounts` erases the venue's devices in the statement before; guarded too, an account another device still names is kept by every routine (`not exists`)",
  'staff_members.staff_members_user_id_auth_user_id_fk':
    'guarded: every routine keeps an account a staff member names (`not exists`)',
  // `auth_passkey`, erased only with its account.
  'auth_session.auth_session_passkey_id_auth_passkey_id_fk':
    'cascade: the sessions made with a passkey go with it',
  'person_phones.person_phones_passkey_id_auth_passkey_id_fk':
    'children first: `purgeService` erases the phones of the people it erases before it calls `purge_phone_accounts`; guarded too, an account with a passkey that a phone still names is kept (`not exists`)',
  // `areas`, erased by the venue's purge (after its service rows, routes and tables) and `purgeTables` (an area deleted 30 days ago, whose tables were archived with it).
  'menu_routes.menu_routes_area_fk':
    'children first: `purgeVenue` erases the routes of the venue before its areas, `purgeTables` the routes of the areas it erases',
  'reservations.reservations_requested_area_fk':
    'guarded: the venue purge erases the reservations first; `purgeTables` keeps an area a reservation asked for (`not exists`)',
  'tables.tables_area_fk':
    'children first, then guarded: deleting an area archives its tables with it, both steps erase the tables before the areas, and `purgeTables` reads the areas after them, so one whose table is held back waits (`not exists`)',
  // `bars`, erased by the venue purge only, after the tables and the service rows that name a bar.
  'payments.payments_bar_fk':
    'children first: erased by `deleteVenueService` and the tables step, both before the bars',
  'sent_orders.sent_orders_bar_fk':
    'children first: erased by `deleteVenueService` and the tables step, both before the bars',
  'tables.tables_bar_fk':
    'children first: erased by `deleteVenueService` and the tables step, both before the bars',
  // The till layer's own link tables, erased by the instance purge (D91), answer for their keys
  // in `TILL_PURGED_KEY_ANSWERS` above: three of them, into those tables, `integrations` and
  // `venues`.
  // `floor_plans`, erased by the venue purge only (`VENUE_SERVICE_TABLES`).
  'spots.spots_plan_fk': 'children first: the spots go before the plan they name',
  // `guests`, erased by the venue purge only (`VENUE_SERVICE_TABLES`).
  'guest_private_notes.guest_private_notes_guest_fk':
    'children first: the notes and the reservations go before the guest record',
  'reservations.reservations_guest_fk':
    'children first: the notes and the reservations go before the guest record',
  // `integrations`, erased by the instance purge, and only once no source record of it is still cited.
  'job_runs.job_runs_integration_fk': 'children first: erased earlier in the same transaction',
  'source_links.source_links_integration_fk':
    'children first: erased earlier in the same transaction',
  'source_records.source_records_integration_fk':
    'children first: erased earlier in the same transaction',
  // `menus`, erased by the venue purge and `purgeMenu`, through `deleteMenus`.
  'item_first_published.item_first_published_menu_fk':
    'children first: erased before `deleteMenus` runs',
  'menu_routes.menu_routes_menu_fk':
    'set null: the key is `on delete set null` (a route without a menu falls back to the venue default)',
  'publish_pointers.publish_pointers_menu_fk': 'children first: erased before `deleteMenus` runs',
  'snapshots.snapshots_menu_fk': 'children first: erased before `deleteMenus` runs',
  'venues.venues_live_menu_fk':
    'set null: the key is `on delete set null`; the venue row itself goes last',
  // `nodes`, erased by `deleteNodes`, which takes a whole subtree.
  'events.events_node_fk': 'children first: `deleteNodes` erases it before the nodes',
  'field_values.field_values_node_fk': 'children first: `deleteNodes` erases it before the nodes',
  'item_first_published.item_first_published_node_fk':
    'children first: `deleteNodes` erases it before the nodes',
  'menus.menus_root_node_fk':
    'children first: `deleteMenus` erases the menus before it calls `deleteNodes`',
  'nodes.nodes_parent_fk':
    'same statement: a subtree goes in one `delete`, so the key is checked at its end',
  'placement_removals.placement_removals_item_fk':
    'children first: `deleteNodes` erases it before the nodes',
  'placement_removals.placement_removals_menu_fk':
    'children first: `deleteNodes` erases it before the nodes',
  'placements.placements_item_fk': 'children first: `deleteNodes` erases it before the nodes',
  'placements.placements_section_fk': 'children first: `deleteNodes` erases it before the nodes',
  'source_links.source_links_node_fk': 'children first: `deleteNodes` erases it before the nodes',
  // `payment_holds`, erased by `deleteDuePayments`, with the payment past its 18 months.
  'payment_refunds.payment_refunds_hold_fk':
    'children first: the refunds and the steps go before the hold',
  'payment_steps.payment_steps_hold_fk':
    'children first: the refunds and the steps go before the hold',
  // `payments`, erased by `deleteDuePayments` (#112); named again in `PAYMENT_NAMING_TABLES`, which has its own test.
  'payment_holds.payment_holds_payment_fk':
    'children first: erased before the money, by `deleteDuePayments` or by `purgeService` above it',
  'payment_lines.payment_lines_payment_fk':
    'children first: erased before the money, by `deleteDuePayments` or by `purgeService` above it',
  'payment_refunds.payment_refunds_payment_fk':
    'children first: erased before the money, by `deleteDuePayments` or by `purgeService` above it',
  'payment_steps.payment_steps_payment_fk':
    'children first: erased before the money, by `deleteDuePayments` or by `purgeService` above it',
  'song_supports.song_supports_payment_fk':
    'children first: erased before the money, by `deleteDuePayments` or by `purgeService` above it',
  // `reservations`, erased by the venue purge only (`VENUE_SERVICE_CHILD_TABLES`, then `VENUE_SERVICE_TABLES`).
  'payments.payments_reservation_fk': 'children first: erased before the reservation it names',
  // The prepayment a party's bill was credited with (#682, migration 0069, D181). Its writer only
  // ever links a reservation of the payment's own venue, so it goes with its neighbour above.
  'payments.payments_advance_reservation_fk':
    'children first: erased before the reservation it names',
  'reservation_spots.reservation_spots_reservation_fk':
    'children first: erased before the reservation it names',
  // `sent_orders`, erased by `purgeService` at the sent order's `retain_until`.
  'payments.payments_sent_order_fk':
    'guarded: the `kept` set holds back any sent order a payment names',
  'sent_order_notes.sent_order_notes_sent_order_fk':
    'children first: the notes of a due sent order go in the statement before it',
  'sent_orders.sent_orders_duplicate_of_fk':
    'guarded: the recursive `kept` set closes over `duplicate_of`, so a kept copy keeps its original',
  // `sittings`, erased by `purgeService` at the sitting's `retain_until`.
  'payments.payments_sitting_fk':
    'guarded: the sitting goes only while no row of this kind names it (`not exists`)',
  'sent_orders.sent_orders_sitting_fk':
    'guarded: the sitting goes only while no row of this kind names it (`not exists`)',
  'table_orders.table_orders_sitting_fk':
    'guarded: the sitting goes only while no row of this kind names it (`not exists`)',
  'waiter_calls.waiter_calls_sitting_fk':
    'guarded: the sitting goes only while no row of this kind names it (`not exists`)',
  // `snapshots`, erased by the venue purge and `purgeVersions` (D96).
  'publish_pointers.publish_pointers_snapshot_fk':
    'guarded: `versionsToPurge` keeps what the publish pointer names; the venue purge erases the pointers first',
  'snapshots.snapshots_restores_fk':
    'guarded: `versionsToPurge` keeps a kept rollback record’s target, and the rest go in one statement',
  // `song_prices`, erased by `purgeService`, once the night is 18 months past (#521).
  'song_requests.song_requests_price_fk':
    'guarded: a price row goes only while no request was priced by it (`not exists`)',
  // `song_requests`, erased by `purgeService`, once the night is 18 months past (#521).
  'payments.payments_song_request_fk':
    'guarded: the request goes only while no row of this kind names it (`not exists`)',
  'song_awaiting.song_awaiting_request_fk':
    'guarded: the request goes only while no row of this kind names it (`not exists`)',
  'song_cooldowns.song_cooldowns_request_fk':
    'guarded: the request goes only while no row of this kind names it (`not exists`)',
  'song_supports.song_supports_request_fk':
    'guarded: the request goes only while no row of this kind names it (`not exists`)',
  // The one key a request holds into itself: a greeting order names the song it asks to be read
  // with (D203), and both rows are requests of the same night.
  'song_requests.song_requests_attached_to_fk':
    'guarded: the song goes only while no greeting of ours asks to be read with it (`not exists`)',
  // `songs`, erased by `purgeCatalogue` (#522, D174): the catalogue belongs to no venue, and a row goes 30 days after it was last taken from the service.
  'song_cooldowns.song_cooldowns_song_fk':
    "guarded: `purgeCatalogue` asks every organisation in its own transaction which songs are referred to and erases none of those (a system transaction sees no venue's rows)",
  'song_requests.song_requests_song_fk':
    "guarded: `purgeCatalogue` asks every organisation in its own transaction which songs are referred to and erases none of those (a system transaction sees no venue's rows)",
  // `source_records`, erased by the instance purge (D91).
  'field_values.field_values_source_record_fk':
    "guarded: a record a kept node's till value cites stays (`notExists`)",
  // `spots`, erased by the venue purge only (`VENUE_SERVICE_CHILD_TABLES` first).
  'reservation_spots.reservation_spots_spot_fk':
    "children first: the reservation's holds go before the spot",
  // `staff_members`, erased by `purgeService`, 18 months after the member was archived and once
  // nothing kept names him: no record Log entry, and none of the three rows below, which only the
  // venue purge erases. The member waits for them (`not exists`), as he waits for a Log entry; a
  // reservation's name of him is cleared at his `retain_until` (D186), so only the note and the
  // device can still hold him.
  'guest_private_notes.guest_private_notes_staff_fk':
    'guarded: only the venue purge erases the notes, so `purgeService` keeps the member who wrote one (`not exists`)',
  'reservations.reservations_made_by_fk':
    'guarded: `purgeService` keeps a member a reservation names (`not exists`); the purge tick clears `made_by` first once the member is past `retain_until` (D186: `clearArchivedMakers`, an update through `applyService`, never a delete), and only the venue purge erases the reservations',
  'shared_devices.shared_devices_person_fk':
    'guarded: only the venue purge erases the devices, so `purgeService` keeps the member a device was last used by (`not exists`)',
  'staff_assignments.staff_assignments_staff_member_fk':
    'children first: the assignments go in the statement before the member',
  'role_assignments.role_assignments_staff_member_fk':
    'children first: the assignments go in a statement before the member',
  'person_phones.person_phones_person_fk':
    'children first: their own phones go in a statement before the member',
  'person_phone_codes.person_phone_codes_person_fk':
    'children first: the codes for their phone go in a statement before the member',
  // `tables`, erased by the venue purge (after every service row) and `purgeTables` (a table deleted 30 days ago).
  'bill_readings.bill_readings_table_fk':
    'children first: the readings go in the statement before the tables',
  'menu_routes.menu_routes_table_fk':
    'children first: the routes go in the statement before the tables',
  'payment_lines.payment_lines_table_fk':
    "guarded: a line of a split bill can name a table its payment does not, so `purgeTables` keeps a table while any line names it (`not exists`); the line goes with its payment at the money's own 18 months",
  'payments.payments_payment_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  'payments.payments_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  'places.places_table_fk':
    'set null: the key is `on delete set null` (migration 0026), so a till place never holds a table back',
  'sent_orders.sent_orders_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  'sittings.sittings_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  'spots.spots_table_fk':
    'guarded: a spot keeps its table id when the table is archived, so `purgeTables` keeps a table while a spot names it (`not exists`); the spots go with the venue',
  'table_orders.table_orders_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  'waiter_calls.waiter_calls_table_fk':
    'guarded: `purgeTables` keeps a table while a row of this kind names it (`not exists`); the venue purge erases them first',
  // `venue_roles`, erased by the venue purge only (`VENUE_SERVICE_TABLES`).
  'staff_assignments.staff_assignments_role_fk':
    'children first: the assignments go before the roles',
  // `roles` of one venue, erased by the venue purge only (`VENUE_SERVICE_TABLES`).
  'role_assignments.role_assignments_role_fk':
    'children first: a role with a venue is held in that venue only, and those assignments go before it',
  'shared_devices.shared_devices_role_fk':
    "children first: only a tablet of the same venue can hold a venue's own role, and `eraseVenueDevices` erases the venue's tablets, stopped ones too, before `deleteVenueService` erases its roles (#1528)",
  // `venues`, erased by the venue purge, last of all; `venueTablesNotAccountedFor` already holds that list complete, table by table.
  'alerts.alerts_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'areas.areas_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'bars.bars_venue_fk': 'children first: erased by a step of the venue purge before the venue row',
  'bill_readings.bill_readings_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'floor_plans.floor_plans_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'guest_private_notes.guest_private_notes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'guests.guests_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'item_first_published.item_first_published_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'locks.locks_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'log_entries.log_entries_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'menu_routes.menu_routes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'menus.menus_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'night_items.night_items_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'pauses.pauses_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payment_accounts.payment_accounts_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payment_holds.payment_holds_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payment_lines.payment_lines_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payment_refunds.payment_refunds_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payment_steps.payment_steps_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'payments.payments_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'publish_pointers.publish_pointers_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'reservation_nights.reservation_nights_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'reservation_settings.reservation_settings_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'reservations.reservations_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'sent_order_notes.sent_order_notes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'sent_orders.sent_orders_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'service_days.service_days_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'shared_devices.shared_devices_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'device_pairing_codes.device_pairing_codes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'person_phone_codes.person_phone_codes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'sittings.sittings_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'snapshots.snapshots_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'music_venue_searches.music_venue_searches_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_awaiting.song_awaiting_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_cooldowns.song_cooldowns_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_nights.song_nights_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_prices.song_prices_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_requests.song_requests_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_settings.song_settings_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'song_supports.song_supports_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'spots.spots_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'role_assignments.role_assignments_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'roles.roles_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'staff_assignments.staff_assignments_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'table_orders.table_orders_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'tables.tables_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'tags.tags_venue_fk': 'children first: erased by a step of the venue purge before the venue row',
  'attributes.attributes_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'option_headings.option_headings_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'venue_roles.venue_roles_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'venue_slug_history.venue_slug_history_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'venue_spot_kinds.venue_spot_kinds_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
  'waiter_calls.waiter_calls_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
}

/**
 * The tables the purge erases through a routine rather than by a DELETE of its own (#863). The
 * purge role holds no privilege on them, so a query of its grants cannot find them, and every key
 * into them must still be answered above: `purge_device_accounts`,
 * `purge_orphan_device_accounts` (#935) and `purge_phone_accounts` (#1280) erase `auth_user` rows,
 * and the last one's passkeys go with them.
 */
export const ROUTINE_ERASED_TABLES: readonly string[] = ['auth_user', 'auth_passkey']

/**
 * The keys above that no step of the purge answers for. **Empty, and it stays empty** (#706).
 *
 * #522 found six, written down here so the test could hold the list where it was: a baseline that
 * may shrink and never grow, as `scripts/vendor-words.baseline.json` only lowers (D67). #706
 * answered all six — three in `purgeTables`, which now keeps a table a payment line or a spot
 * names and an area a reservation asked for, and three in `purgeService`, which now keeps an
 * archived staff member a reservation, a private note or a shared device still names.
 *
 * The baseline is kept rather than deleted because the test reads it: `purge-service.test.ts`
 * fails on an answer that says "no step names it" and on a baseline that is not empty, so the next
 * table pointing into a purged one cannot be landed as a line here alone. A key that genuinely
 * cannot be answered without keeping less than a decision says to keep is a stop-and-ask, never a
 * new entry here.
 */
export const KEYS_WITHOUT_A_STEP: readonly string[] = []

/**
 * Which of `keys` this record does not name, and which it names that are not in `keys`, sorted:
 * an empty answer on both sides is the only passing one. The caller reads the keys out of
 * Postgres (`pg_constraint`, the tables the purge role may delete from and
 * `ROUTINE_ERASED_TABLES`), so a key added tomorrow is among them.
 */
export function purgeKeysNotAccountedFor(keys: readonly string[]): {
  readonly missing: readonly string[]
  readonly gone: readonly string[]
} {
  const named = new Set(Object.keys(PURGED_KEY_ANSWERS))
  const found = new Set(keys)
  return {
    missing: [...found].filter((key) => !named.has(key)).sort(),
    gone: [...named].filter((key) => !found.has(key)).sort(),
  }
}

/** The keys whose answer is that no step names them, as the record itself says it. */
export function keysWithoutAStep(): readonly string[] {
  return Object.entries(PURGED_KEY_ANSWERS)
    .filter(([, answer]) => answer.startsWith('no step names it'))
    .map(([key]) => key)
    .sort()
}
