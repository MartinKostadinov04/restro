-- The roles of the venues become the organisation's (the permissions plan §7, D212), and the old
-- tables are closed to the app. The first and the last part are core's `CONVERSION_CHECK_SQL` and
-- `CONVERSION_SQL` (packages/core/src/service/access/conversion-sql.ts), written from the
-- permission list: change them there, never here. Every pending migration runs in one transaction,
-- so a case it cannot convert stops it with nothing changed, and so does a table that stays busy
-- for 2 seconds; then it can be run again. The way back is
-- packages/db/migrations-reverse/0095_move_roles.down.sql.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "restro"."venues" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."tenants" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."venue_roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
LOCK TABLE "restro"."auth_member", "restro"."operators" IN SHARE MODE;--> statement-breakpoint
DO $$
DECLARE
  found text;
BEGIN
  SELECT string_agg(
      problem.tenant_id || ' (' || coalesce((
        SELECT string_agg(v.name, ', ' ORDER BY v.id) FROM "restro"."venues" v
          WHERE v.tenant_id = problem.tenant_id AND v.archived_at IS NULL
      ), 'no venue') || '): ' || problem.what,
      '; ' ORDER BY problem.at, problem.tenant_id)
    INTO found
    FROM (
      SELECT 1 AS at, t.id AS tenant_id, 'the organisation has no owner' AS what
        FROM "restro"."tenants" t
        WHERE NOT EXISTS (
          SELECT 1 FROM "restro"."auth_member" am
            WHERE am.organization_id = t.id AND EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'owner')
        )
      UNION ALL
      SELECT DISTINCT 2, sm.tenant_id, 'two people of the organisation have the same account'
        FROM "restro"."staff_members" sm
        WHERE sm.user_id IS NOT NULL AND sm.archived_at IS NULL
        GROUP BY sm.tenant_id, sm.user_id
        HAVING count(*) > 1
      UNION ALL
      SELECT DISTINCT 3, place.tenant_id, 'an account of Restro''s team is a member of the organisation'
        FROM (
          SELECT am.organization_id AS tenant_id, am.user_id FROM "restro"."auth_member" am
            WHERE lower(btrim(am.role)) <> 'left'
          UNION ALL
          SELECT sm.tenant_id, sm.user_id FROM "restro"."staff_members" sm
            WHERE sm.archived_at IS NULL
        ) AS place
        JOIN "restro"."operators" o ON o.user_id = place.user_id AND o.revoked_at IS NULL
      UNION ALL
      SELECT DISTINCT 4, vr.tenant_id, 'a role has "reservations.manage" without "reservations.tonight"'
        FROM "restro"."venue_roles" vr
        CROSS JOIN LATERAL (SELECT CASE
            WHEN vr.default_kind = 'staff' AND jsonb_typeof(vr.known_permissions) IS DISTINCT FROM 'array'
              THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'alerts.answer', 'sold_out', 'night.view', 'reservations.tonight']::text[]
            WHEN vr.default_kind = 'manager' AND jsonb_typeof(vr.known_permissions) IS DISTINCT FROM 'array'
              THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.reservations', 'settings.guests', 'songs.queue']::text[]
            WHEN vr.default_kind = 'owner'
              THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.guards', 'settings.codes', 'settings.payment_tables', 'settings.alerts', 'settings.connect_payments', 'settings.roles', 'settings.reservations', 'settings.guests', 'songs.queue', 'settings.songs']::text[]
            ELSE ARRAY(
              SELECT tick.key FROM jsonb_array_elements_text(vr.permissions) AS tick(key)
                WHERE tick.key = ANY (ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.guards', 'settings.codes', 'settings.payment_tables', 'settings.alerts', 'settings.connect_payments', 'settings.roles', 'settings.reservations', 'settings.guests', 'songs.queue', 'settings.songs']::text[])
            )
          END AS held) AS old
        WHERE vr.archived_at IS NULL
          AND 'reservations.manage' = ANY (old.held)
          AND NOT 'reservations.tonight' = ANY (old.held)
    ) AS problem;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'The roles were not moved and nothing was changed. %', found;
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "restro"."roles" ADD COLUMN "venue_id" text;--> statement-breakpoint
ALTER TABLE "restro"."roles" ADD CONSTRAINT "roles_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "roles_venue_shipped_unique" ON "restro"."roles" USING btree ("tenant_id","venue_id","kind") WHERE "restro"."roles"."kind" in ('venue_owner', 'manager', 'staff') and "restro"."roles"."venue_id" is not null and "restro"."roles"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "staff_members_live_account_unique" ON "restro"."staff_members" USING btree ("tenant_id","user_id") WHERE "restro"."staff_members"."user_id" is not null and "restro"."staff_members"."archived_at" is null;--> statement-breakpoint
ALTER TABLE "restro"."roles" ADD CONSTRAINT "roles_venue" CHECK ("restro"."roles"."venue_id" is null or "restro"."roles"."kind" is null or "restro"."roles"."kind" in ('venue_owner', 'manager', 'staff'));--> statement-breakpoint
INSERT INTO "restro"."roles"
  (id, tenant_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
SELECT 'rl_' || replace(gen_random_uuid()::text, '-', ''), t.id, shipped.name, shipped.permissions, shipped.kind, 1, 'restro', 'system', 'permissions-conversion'
  FROM "restro"."tenants" t
  CROSS JOIN (VALUES
    ('owner', 'Owner', ARRAY['menu.see', 'menu.item_text', 'menu.item_diet', 'menu.item_options', 'menu.item_translate', 'menu.item_photo', 'menu.item_name', 'menu.item_price', 'menu.item_tags', 'menu.item_hide', 'menu.item_sold_out', 'menu.item_place', 'menu.item_add', 'menu.item_delete', 'menu.item_pay_rule', 'menu.section_add', 'menu.section_name', 'menu.section_move', 'menu.section_hide', 'menu.section_layout', 'menu.section_delete', 'menu.tags_edit', 'menu.menu_edit', 'menu.menu_delete', 'menu.menu_live', 'menu.menu_route', 'menu.menu_copy', 'menu.fill_from_file', 'design.see', 'design.edit', 'publish.see', 'publish.now', 'publish.held', 'publish.back', 'publish.auto', 'tables.see', 'tables.area_edit', 'tables.area_delete', 'tables.table_edit', 'tables.table_delete', 'tables.payment_table', 'tables.pos_tables', 'tables.pay_first', 'codes.see', 'codes.create', 'codes.replace', 'tonight.see', 'tonight.bill_see', 'tonight.orders_see', 'tonight.table_open', 'tonight.table_all', 'tonight.new_guests', 'tonight.share_cancel', 'tonight.table_resume', 'tonight.pause', 'tonight.pause_lift', 'calls.see', 'calls.answer', 'calls.alert_done', 'calls.order_found', 'calls.receipt', 'calls.receipt_number', 'calls.push', 'payments.todo_see', 'payments.see', 'payments.find', 'payments.refund_line', 'payments.storno', 'payments.answer', 'payments.dispute', 'records.log', 'records.night', 'records.past', 'records.tips', 'records.money', 'records.download', 'records.export', 'bookings.see', 'bookings.take', 'bookings.edit', 'bookings.cancel', 'bookings.online', 'bookings.arrive', 'bookings.no_show', 'bookings.tables', 'bookings.waiting', 'bookings.delete_any', 'bookings.put_back', 'bookings.block', 'bookings.past_night', 'bookings.end_night', 'booking_money.rule', 'booking_money.link', 'booking_money.cash', 'booking_money.record', 'booking_money.till', 'booking_money.close', 'guests.see', 'guests.edit', 'guests.notes_see', 'guests.notes_edit', 'guests.erase', 'booking_settings.see', 'booking_settings.rules', 'booking_settings.plan', 'booking_settings.closed', 'booking_settings.online', 'booking_settings.prepay', 'booking_settings.pin', 'songs.see', 'songs.play', 'songs.refuse', 'songs.greeting', 'songs.door', 'songs.waiting_size', 'songs.settings', 'songs.prices', 'people.see', 'people.edit', 'people.give_role', 'people.remove', 'people.pin', 'people.phone', 'roles.see', 'roles.edit', 'devices.see', 'devices.add', 'devices.remove', 'venue.see', 'venue.order_rules', 'venue.hours', 'venue.alerts', 'venue.telegram', 'venue.features', 'venue.name', 'venue.offline', 'venue.modules', 'account.see', 'account.connect', 'account.legal', 'account.minimum', 'account.pay_first', 'venue_pos.see', 'venue_pos.rules', 'venue_pos.now', 'org_people.see', 'org_people.give', 'styles.save', 'styles.delete', 'pos.edit', 'pos.connect', 'pos.remove', 'pos.sync_all', 'venues.create', 'owner.venue_delete', 'owner.rename', 'owner.owners']::text[]),
    ('admin', 'Admin', ARRAY['menu.see', 'menu.item_text', 'menu.item_diet', 'menu.item_options', 'menu.item_translate', 'menu.item_photo', 'menu.item_name', 'menu.item_price', 'menu.item_tags', 'menu.item_hide', 'menu.item_sold_out', 'menu.item_place', 'menu.item_add', 'menu.item_delete', 'menu.item_pay_rule', 'menu.section_add', 'menu.section_name', 'menu.section_move', 'menu.section_hide', 'menu.section_layout', 'menu.section_delete', 'menu.tags_edit', 'menu.menu_edit', 'menu.menu_delete', 'menu.menu_live', 'menu.menu_route', 'menu.menu_copy', 'menu.fill_from_file', 'design.see', 'design.edit', 'publish.see', 'publish.now', 'publish.held', 'publish.back', 'publish.auto', 'tables.see', 'tables.area_edit', 'tables.area_delete', 'tables.table_edit', 'tables.table_delete', 'tables.payment_table', 'tables.pos_tables', 'tables.pay_first', 'codes.see', 'codes.create', 'codes.replace', 'tonight.see', 'tonight.bill_see', 'tonight.orders_see', 'tonight.table_open', 'tonight.table_all', 'tonight.new_guests', 'tonight.share_cancel', 'tonight.table_resume', 'tonight.pause', 'tonight.pause_lift', 'calls.see', 'calls.answer', 'calls.alert_done', 'calls.order_found', 'calls.receipt', 'calls.receipt_number', 'calls.push', 'payments.todo_see', 'payments.see', 'payments.find', 'payments.refund_line', 'payments.storno', 'payments.answer', 'payments.dispute', 'records.log', 'records.night', 'records.past', 'records.tips', 'records.money', 'records.download', 'records.export', 'bookings.see', 'bookings.take', 'bookings.edit', 'bookings.cancel', 'bookings.online', 'bookings.arrive', 'bookings.no_show', 'bookings.tables', 'bookings.waiting', 'bookings.delete_any', 'bookings.put_back', 'bookings.block', 'bookings.past_night', 'bookings.end_night', 'booking_money.rule', 'booking_money.link', 'booking_money.cash', 'booking_money.record', 'booking_money.till', 'booking_money.close', 'guests.see', 'guests.edit', 'guests.notes_see', 'guests.notes_edit', 'guests.erase', 'booking_settings.see', 'booking_settings.rules', 'booking_settings.plan', 'booking_settings.closed', 'booking_settings.online', 'booking_settings.prepay', 'booking_settings.pin', 'songs.see', 'songs.play', 'songs.refuse', 'songs.greeting', 'songs.door', 'songs.waiting_size', 'songs.settings', 'songs.prices', 'people.see', 'people.edit', 'people.give_role', 'people.remove', 'people.pin', 'people.phone', 'roles.see', 'roles.edit', 'devices.see', 'devices.remove', 'venue.see', 'venue.order_rules', 'venue.hours', 'venue.alerts', 'venue.telegram', 'venue.features', 'venue.name', 'venue.offline', 'account.see', 'account.connect', 'account.legal', 'account.minimum', 'account.pay_first', 'venue_pos.see', 'venue_pos.rules', 'venue_pos.now', 'org_people.see', 'org_people.give', 'styles.save', 'styles.delete', 'pos.edit', 'pos.connect', 'pos.remove', 'pos.sync_all', 'venues.create']::text[]),
    ('shared_tablet', 'Shared tablet', ARRAY['tonight.see', 'tonight.bill_see', 'tonight.orders_see', 'tonight.table_open', 'tonight.new_guests', 'tonight.share_cancel', 'tonight.pause', 'calls.see', 'calls.answer', 'calls.receipt', 'calls.receipt_number', 'calls.push', 'bookings.see', 'bookings.arrive', 'bookings.no_show', 'bookings.tables', 'bookings.waiting', 'booking_money.till', 'guests.see']::text[])
  ) AS shipped(kind, name, permissions);--> statement-breakpoint
INSERT INTO "restro"."roles"
  (id, tenant_id, venue_id, name, permissions, kind, edited_at, catalogue_seen, archived_at, source, actor, job_id, created_at, updated_at)
SELECT vr.id, vr.tenant_id, vr.venue_id,
  CASE WHEN vr.default_kind = 'owner'
    THEN 'Owner' || ' (' || btrim(left(btrim(v.name), 100)) || ')'
    ELSE vr.name END,
  ARRAY(
    SELECT every_key.key FROM (
    SELECT given.at, given.key FROM (VALUES (0, 'menu.see'), (28, 'design.see'), (30, 'publish.see'), (35, 'tables.see'), (102, 'booking_settings.see'), (128, 'venue.see'), (137, 'account.see'), (142, 'venue_pos.see')) AS given(at, key)
      WHERE cardinality(old.held) > 0 AND NOT old.held <@ ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'alerts.answer', 'sold_out', 'night.view', 'reservations.tonight', 'songs.queue']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (10, 'menu.item_sold_out')) AS given(at, key)
      WHERE old.held && ARRAY['sold_out']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (40, 'tables.payment_table'), (41, 'tables.pos_tables'), (42, 'tables.pay_first')) AS given(at, key)
      WHERE old.held && ARRAY['settings.payment_tables']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (46, 'tonight.see'), (47, 'tonight.bill_see'), (48, 'tonight.orders_see')) AS given(at, key)
      WHERE cardinality(old.held) > 0 AND NOT (old.held <@ ARRAY['songs.queue', 'ordering.pause']::text[] AND old.held @> ARRAY['songs.queue']::text[])
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (49, 'tonight.table_open'), (50, 'tonight.table_all'), (51, 'tonight.new_guests'), (52, 'tonight.share_cancel')) AS given(at, key)
      WHERE old.held && ARRAY['tables.open_close']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (53, 'tonight.table_resume')) AS given(at, key)
      WHERE old.held && ARRAY['tables.resume']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (54, 'tonight.pause')) AS given(at, key)
      WHERE old.held && ARRAY['ordering.pause']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (55, 'tonight.pause_lift')) AS given(at, key)
      WHERE old.held && ARRAY['ordering.lift']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (56, 'calls.see'), (57, 'calls.answer'), (58, 'calls.alert_done'), (59, 'calls.order_found'), (60, 'calls.receipt'), (61, 'calls.receipt_number'), (62, 'calls.push'), (66, 'payments.refund_line')) AS given(at, key)
      WHERE old.held && ARRAY['alerts.answer']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (63, 'payments.todo_see'), (67, 'payments.storno'), (68, 'payments.answer')) AS given(at, key)
      WHERE old.held && ARRAY['money.follow_up']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (64, 'payments.see')) AS given(at, key)
      WHERE old.held && ARRAY['night.view', 'night.view_full', 'log.view']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (65, 'payments.find')) AS given(at, key)
      WHERE old.held @> ARRAY['log.view', 'money.follow_up']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (69, 'payments.dispute'), (74, 'records.money')) AS given(at, key)
      WHERE old.held @> ARRAY['money.follow_up', 'night.view_full']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (70, 'records.log')) AS given(at, key)
      WHERE old.held && ARRAY['log.view']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (71, 'records.night'), (72, 'records.past')) AS given(at, key)
      WHERE old.held && ARRAY['night.view', 'night.view_full']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (73, 'records.tips'), (75, 'records.download')) AS given(at, key)
      WHERE old.held && ARRAY['night.view_full']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (76, 'records.export')) AS given(at, key)
      WHERE old.held @> ARRAY['log.view', 'night.view_full']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (77, 'bookings.see'), (78, 'bookings.take'), (81, 'bookings.online'), (82, 'bookings.arrive'), (83, 'bookings.no_show'), (84, 'bookings.tables'), (85, 'bookings.waiting'), (95, 'booking_money.till'), (97, 'guests.see'), (98, 'guests.edit')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.tonight']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (79, 'bookings.edit'), (80, 'bookings.cancel')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.tonight', 'reservations.manage']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (86, 'bookings.delete_any'), (87, 'bookings.put_back')) AS given(at, key)
      WHERE old.held @> ARRAY['reservations.tonight', 'reservations.manage']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (88, 'bookings.block')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.block']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (89, 'bookings.past_night')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.edit_past']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (90, 'bookings.end_night')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.end_night']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (91, 'booking_money.rule'), (94, 'booking_money.record')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.pay_rule']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (92, 'booking_money.link'), (93, 'booking_money.cash')) AS given(at, key)
      WHERE old.held && ARRAY['reservations.manage']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (96, 'booking_money.close'), (138, 'account.connect'), (139, 'account.legal'), (140, 'account.minimum'), (141, 'account.pay_first')) AS given(at, key)
      WHERE old.held && ARRAY['settings.connect_payments']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (99, 'guests.notes_see'), (100, 'guests.notes_edit'), (101, 'guests.erase')) AS given(at, key)
      WHERE old.held && ARRAY['settings.guests']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (103, 'booking_settings.rules'), (104, 'booking_settings.plan'), (105, 'booking_settings.closed'), (106, 'booking_settings.online'), (107, 'booking_settings.prepay'), (108, 'booking_settings.pin')) AS given(at, key)
      WHERE old.held && ARRAY['settings.reservations']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (109, 'songs.see'), (110, 'songs.play'), (111, 'songs.refuse'), (112, 'songs.greeting'), (114, 'songs.waiting_size')) AS given(at, key)
      WHERE old.held && ARRAY['songs.queue']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (113, 'songs.door')) AS given(at, key)
      WHERE old.held @> ARRAY['ordering.pause', 'songs.queue']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (115, 'songs.settings'), (116, 'songs.prices')) AS given(at, key)
      WHERE old.held && ARRAY['settings.songs']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (117, 'people.see'), (118, 'people.edit'), (119, 'people.give_role'), (120, 'people.remove'), (121, 'people.pin'), (122, 'people.phone'), (123, 'roles.see'), (124, 'roles.edit'), (125, 'devices.see'), (127, 'devices.remove')) AS given(at, key)
      WHERE old.held && ARRAY['settings.roles']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (129, 'venue.order_rules'), (130, 'venue.hours')) AS given(at, key)
      WHERE old.held && ARRAY['settings.guards']::text[]
    UNION ALL
    SELECT given.at, given.key FROM (VALUES (131, 'venue.alerts'), (132, 'venue.telegram')) AS given(at, key)
      WHERE old.held && ARRAY['settings.alerts']::text[]
    ) AS every_key ORDER BY every_key.at
  ),
  CASE vr.default_kind WHEN 'owner' THEN 'venue_owner' ELSE vr.default_kind END,
  CASE WHEN jsonb_typeof(vr.known_permissions) = 'array' THEN vr.updated_at END,
  1, vr.archived_at, vr.source, vr.actor, vr.job_id, vr.created_at, vr.updated_at
  FROM "restro"."venue_roles" vr
  JOIN "restro"."venues" v ON v.tenant_id = vr.tenant_id AND v.id = vr.venue_id
  CROSS JOIN LATERAL (SELECT CASE
    WHEN vr.default_kind = 'staff' AND jsonb_typeof(vr.known_permissions) IS DISTINCT FROM 'array'
      THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'alerts.answer', 'sold_out', 'night.view', 'reservations.tonight']::text[]
    WHEN vr.default_kind = 'manager' AND jsonb_typeof(vr.known_permissions) IS DISTINCT FROM 'array'
      THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.reservations', 'settings.guests', 'songs.queue']::text[]
    WHEN vr.default_kind = 'owner'
      THEN ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.guards', 'settings.codes', 'settings.payment_tables', 'settings.alerts', 'settings.connect_payments', 'settings.roles', 'settings.reservations', 'settings.guests', 'songs.queue', 'settings.songs']::text[]
    ELSE ARRAY(
      SELECT tick.key FROM jsonb_array_elements_text(vr.permissions) AS tick(key)
        WHERE tick.key = ANY (ARRAY['tables.open_close', 'tables.resume', 'ordering.pause', 'ordering.lift', 'alerts.answer', 'sold_out', 'log.view', 'night.view', 'night.view_full', 'money.follow_up', 'reservations.tonight', 'reservations.manage', 'reservations.pay_rule', 'reservations.block', 'reservations.edit_past', 'reservations.end_night', 'settings.guards', 'settings.codes', 'settings.payment_tables', 'settings.alerts', 'settings.connect_payments', 'settings.roles', 'settings.reservations', 'settings.guests', 'songs.queue', 'settings.songs']::text[])
    )
  END AS held) AS old;--> statement-breakpoint
INSERT INTO "restro"."role_assignments"
  (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, ended_at, source, actor, job_id, created_at, updated_at)
SELECT 'ra_' || replace(gen_random_uuid()::text, '-', ''), sa.tenant_id, sa.staff_member_id, sa.role_id, 'any', sa.venue_id, sa.ended_at,
  sa.source, sa.actor, sa.job_id, sa.created_at, sa.updated_at
  FROM "restro"."staff_assignments" sa;--> statement-breakpoint
INSERT INTO "restro"."staff_members"
  (id, tenant_id, display_name, user_id, source, actor, job_id)
SELECT 'sm_' || replace(gen_random_uuid()::text, '-', ''), am.organization_id, coalesce(nullif(btrim(left(btrim(u.name), 60)), ''), 'Owner'), am.user_id, 'restro', 'system', 'permissions-conversion'
  FROM "restro"."auth_member" am
  JOIN "restro"."tenants" t ON t.id = am.organization_id
  JOIN "restro"."auth_user" u ON u.id = am.user_id
  WHERE (EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'owner') OR EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'admin'))
    AND NOT EXISTS (
      SELECT 1 FROM "restro"."staff_members" sm
        WHERE sm.tenant_id = am.organization_id AND sm.user_id = am.user_id AND sm.archived_at IS NULL
    );--> statement-breakpoint
INSERT INTO "restro"."role_assignments"
  (id, tenant_id, staff_member_id, role_id, role_holder, source, actor, job_id)
SELECT 'ra_' || replace(gen_random_uuid()::text, '-', ''), am.organization_id, sm.id, r.id, r.holder, 'restro', 'system', 'permissions-conversion'
  FROM "restro"."auth_member" am
  JOIN "restro"."staff_members" sm
    ON sm.tenant_id = am.organization_id AND sm.user_id = am.user_id AND sm.archived_at IS NULL
  JOIN "restro"."roles" r
    ON r.tenant_id = am.organization_id
      AND r.kind = CASE WHEN EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'owner') THEN 'owner' ELSE 'admin' END
  WHERE (EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'owner') OR EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = 'admin'));--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" DISABLE TRIGGER "shared_devices_touch_updated_at";--> statement-breakpoint
UPDATE "restro"."shared_devices" d SET role_id = r.id, role_holder = r.holder
  FROM "restro"."roles" r
  WHERE r.tenant_id = d.tenant_id AND r.kind = 'shared_tablet' AND d.revoked_at IS NULL;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" ENABLE TRIGGER "shared_devices_touch_updated_at";--> statement-breakpoint
ALTER TABLE "restro"."venues" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."tenants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."venue_roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'restro_app') THEN
    REVOKE ALL ON "restro"."venue_roles", "restro"."staff_assignments" FROM restro_app;
  END IF;
END
$$;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
