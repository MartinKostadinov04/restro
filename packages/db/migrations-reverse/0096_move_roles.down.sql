-- The way back from migrations/0096_move_roles.sql (the permissions plan §7, step 4). NOT run by
-- `pnpm db:migrate`. How to go back:
--
--   1. Stop the site and the worker, so nobody writes in between.
--   2. As the migration owner, run this file in one transaction (`psql -1 -v ON_ERROR_STOP=1 -f`).
--      Only on a local or test database; staging and production need Martin's OK (CLAUDE.md).
--   3. Deploy the code from before the change, run `pnpm db:roles`, start both again.
--
-- The old tables are as they were on the day of the conversion, and the app may write them again.
-- A role somebody lost since then they do not get back: an old assignment is ended when its person
-- does not hold that role at that venue any more, and a sign-in's owner or admin role follows what
-- its person holds for the whole organisation now. Two things have to be done again by hand on the
-- Staff page: a role somebody got since then, and every change of a role's permissions. The first
-- query below lists the roles made or changed since then: read its answer before step 3, because a
-- role that lost a permission has it again.
--
-- Statements are separated by Drizzle's breakpoint markers, like a migration's, so the test can run
-- them (packages/core/src/service/access/conversion-sql.test.ts).

ALTER TABLE "restro"."venue_roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 1. What has to be done again by hand: roles made or changed since, by venue.
SELECT r.tenant_id, r.venue_id, r.id, r.name, r.updated_at
  FROM "restro"."roles" r
  LEFT JOIN "restro"."venue_roles" vr ON vr.id = r.id
  WHERE r.archived_at IS NULL
    AND (vr.id IS NULL AND r.job_id <> 'permissions-conversion' OR r.updated_at > vr.updated_at)
  ORDER BY r.tenant_id, r.venue_id, r.id;--> statement-breakpoint

-- 2. Nobody gets back what they lost since.
UPDATE "restro"."staff_assignments" sa SET ended_at = now()
  WHERE sa.ended_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "restro"."role_assignments" ra
        WHERE ra.tenant_id = sa.tenant_id AND ra.staff_member_id = sa.staff_member_id
          AND ra.role_id = sa.role_id AND ra.venue_id = sa.venue_id AND ra.ended_at IS NULL
    );--> statement-breakpoint
UPDATE "restro"."auth_member" am SET role = coalesce(held.kind, 'member')
  FROM (
    SELECT am2.id, (
      SELECT r.kind FROM "restro"."staff_members" sm
        JOIN "restro"."role_assignments" ra
          ON ra.tenant_id = sm.tenant_id AND ra.staff_member_id = sm.id
            AND ra.ended_at IS NULL AND ra.venue_id IS NULL
        JOIN "restro"."roles" r
          ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id AND r.kind IN ('owner', 'admin')
        WHERE sm.tenant_id = am2.organization_id AND sm.user_id = am2.user_id
          AND sm.archived_at IS NULL
        ORDER BY r.kind DESC LIMIT 1
    ) AS kind
    FROM "restro"."auth_member" am2
  ) AS held
  WHERE held.id = am.id
    AND lower(btrim(am.role)) <> 'left'
    -- What the row says today, read as the old code reads it ("member, Owner" is an owner).
    AND coalesce(held.kind, 'member') <> (
      SELECT CASE
          WHEN bool_or(lower(btrim(part.role)) = 'owner') THEN 'owner'
          WHEN bool_or(lower(btrim(part.role)) = 'admin') THEN 'admin'
          ELSE 'member'
        END
        FROM unnest(string_to_array(am.role, ',')) AS part(role)
    );--> statement-breakpoint

-- 3. The new tables are empty again, as before the conversion.
ALTER TABLE "restro"."shared_devices" DISABLE TRIGGER "shared_devices_touch_updated_at";--> statement-breakpoint
UPDATE "restro"."shared_devices" SET role_id = NULL, role_holder = NULL WHERE role_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" ENABLE TRIGGER "shared_devices_touch_updated_at";--> statement-breakpoint
DELETE FROM "restro"."role_assignments";--> statement-breakpoint
DELETE FROM "restro"."roles";--> statement-breakpoint
-- An owner or admin the conversion made a person of; one that something names by now stays.
DO $$
DECLARE
  person text;
BEGIN
  FOR person IN SELECT id FROM "restro"."staff_members" WHERE job_id = 'permissions-conversion' LOOP
    BEGIN
      DELETE FROM "restro"."staff_members" WHERE id = person;
    EXCEPTION WHEN foreign_key_violation THEN
      NULL;
    END;
  END LOOP;
END
$$;--> statement-breakpoint
DROP INDEX "restro"."staff_members_live_account_unique";--> statement-breakpoint
DROP INDEX "restro"."roles_venue_shipped_unique";--> statement-breakpoint
ALTER TABLE "restro"."roles" DROP CONSTRAINT "roles_venue";--> statement-breakpoint
ALTER TABLE "restro"."roles" DROP CONSTRAINT "roles_venue_fk";--> statement-breakpoint
ALTER TABLE "restro"."roles" DROP COLUMN "venue_id";--> statement-breakpoint

-- 4. The app writes the old tables again.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'restro_app') THEN
    GRANT SELECT, INSERT, UPDATE ON "restro"."venue_roles", "restro"."staff_assignments" TO restro_app;
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "restro"."venue_roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 5. Forget 0096 in Drizzle's journal (its `created_at` is the journal's `when` of 0096), so a
--    later `pnpm db:migrate` converts again.
DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798115007362;
  END IF;
END
$$;
