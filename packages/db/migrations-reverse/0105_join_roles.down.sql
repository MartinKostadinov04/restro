-- The way back from migrations/0105_join_roles.sql (the permissions plan §7, step 8). NOT run by
-- `pnpm db:migrate`. How to go back:
--
--   1. Stop the site and the worker, so nobody writes in between.
--   2. As the migration owner, run this file in one transaction (`psql -1 -v ON_ERROR_STOP=1 -f`).
--      Only on a local or test database; staging and production need Martin's OK (CLAUDE.md).
--   3. Deploy the code from before the change, run `pnpm db:roles`, start both again.
--
-- Every venue where somebody has the organisation's Staff or Manager role, or a tablet runs on it, has
-- a role of its own again, holding what the joined one holds now: nobody gains or loses anything. Given
-- for the whole organisation it stays one role, as a role the club made. Who has been shown a PIN is
-- forgotten, and a role that stayed apart has Restro's name for it again.
--
-- Statements are separated by Drizzle's breakpoint markers, like a migration's, so the test can run
-- them (packages/core/src/service/access/join-roles.test.ts).

ALTER TABLE "restro"."venues" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 1. Where each joined role is used, and the role of its own each of those venues gets: the one it had,
--    or a new one.
CREATE TEMPORARY TABLE parted ON COMMIT DROP AS
  SELECT r.tenant_id, r.id AS joined_id, used.venue_id,
    coalesce((
      SELECT own.id FROM "restro"."roles" own
        WHERE own.tenant_id = r.tenant_id AND own.venue_id = used.venue_id AND own.kind = r.kind
          AND own.archived_at IS NOT NULL AND own.job_id = 'roles-joined'
        ORDER BY own.created_at, own.id LIMIT 1
    ), 'rl_' || replace(gen_random_uuid()::text, '-', '')) AS own_id
    FROM "restro"."roles" r
    JOIN LATERAL (
      SELECT ra.venue_id FROM "restro"."role_assignments" ra
        WHERE ra.tenant_id = r.tenant_id AND ra.role_id = r.id AND ra.ended_at IS NULL
          AND ra.venue_id IS NOT NULL
      UNION
      SELECT sd.venue_id FROM "restro"."shared_devices" sd
        WHERE sd.tenant_id = r.tenant_id AND sd.role_id = r.id AND sd.revoked_at IS NULL
    ) AS used ON true
    WHERE r.kind IN ('staff', 'manager') AND r.venue_id IS NULL AND r.archived_at IS NULL;--> statement-breakpoint

-- 2. The ones that stayed apart are called what Restro calls them: nobody could rename one.
UPDATE "restro"."roles" SET name = CASE kind WHEN 'staff' THEN 'Staff' ELSE 'Manager' END,
    version = version + 1, updated_at = now()
  WHERE kind IN ('staff', 'manager') AND venue_id IS NOT NULL AND archived_at IS NULL;--> statement-breakpoint

-- 3. A venue that has one of its own beside it keeps that one as its default, and gets the joined one as
--    a role the club made.
INSERT INTO "restro"."roles"
  (id, tenant_id, venue_id, name, permissions, kind, made_from, edited_at, catalogue_seen, version,
   source, actor, job_id)
SELECT parted.own_id, r.tenant_id, parted.venue_id, r.name, r.permissions,
  CASE WHEN beside.found THEN NULL ELSE r.kind END, CASE WHEN beside.found THEN r.kind END,
  r.edited_at, r.catalogue_seen, 1, 'restro', 'system', 'roles-parted'
  FROM parted
  JOIN "restro"."roles" r ON r.tenant_id = parted.tenant_id AND r.id = parted.joined_id
  CROSS JOIN LATERAL (
    SELECT EXISTS (
      SELECT 1 FROM "restro"."roles" other
        WHERE other.tenant_id = r.tenant_id AND other.venue_id = parted.venue_id
          AND other.kind = r.kind AND other.archived_at IS NULL
    ) AS found
  ) AS beside
  ON CONFLICT (id) DO UPDATE
    SET permissions = excluded.permissions, kind = excluded.kind, made_from = excluded.made_from,
      edited_at = excluded.edited_at, catalogue_seen = excluded.catalogue_seen, archived_at = NULL,
      version = "restro"."roles".version + 1, updated_at = now(),
      source = excluded.source, actor = excluded.actor, job_id = excluded.job_id;--> statement-breakpoint
UPDATE "restro"."role_assignments" ra SET role_id = parted.own_id, updated_at = now()
  FROM parted
  WHERE ra.tenant_id = parted.tenant_id AND ra.role_id = parted.joined_id
    AND ra.venue_id = parted.venue_id AND ra.ended_at IS NULL;--> statement-breakpoint
UPDATE "restro"."shared_devices" sd SET role_id = parted.own_id, updated_at = now()
  FROM parted
  WHERE sd.tenant_id = parted.tenant_id AND sd.role_id = parted.joined_id
    AND sd.venue_id = parted.venue_id AND sd.revoked_at IS NULL;--> statement-breakpoint

-- 4. The joined one: a role the club made where somebody has it for the whole organisation, else put away.
UPDATE "restro"."roles" r
  SET made_from = r.kind, kind = NULL, version = r.version + 1, updated_at = now(),
    archived_at = CASE WHEN EXISTS (
      SELECT 1 FROM "restro"."role_assignments" ra
        WHERE ra.tenant_id = r.tenant_id AND ra.role_id = r.id AND ra.ended_at IS NULL
    ) THEN NULL ELSE now() END,
    source = 'restro', actor = 'system', job_id = 'roles-parted'
  WHERE r.kind IN ('staff', 'manager') AND r.venue_id IS NULL AND r.archived_at IS NULL;--> statement-breakpoint

DROP INDEX "restro"."roles_organization_shipped_unique";--> statement-breakpoint
ALTER TABLE "restro"."staff_members" DROP CONSTRAINT "staff_members_pin_seen_by";--> statement-breakpoint
ALTER TABLE "restro"."staff_members" DROP COLUMN "pin_seen_by";--> statement-breakpoint
ALTER TABLE "restro"."venues" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 5. Forget 0105 in Drizzle's journal (its `created_at` is the journal's `when` of 0105), so a later
--    `pnpm db:migrate` joins them again.
DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798832822782;
  END IF;
END
$$;
