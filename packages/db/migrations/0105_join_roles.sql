-- One Staff and one Manager role for the organisation (the permissions plan, §7 step 8; #1278), and
-- who has been shown each PIN (§5).
--
-- Joining: of an organisation's Staff roles that nobody changed, those that hold exactly the same
-- become one, which names no venue, and so do its Manager roles. Everybody has it at the venues where
-- they had their own, so nobody holds anything more or less anywhere. One the club changed stays that
-- venue's, with the venue's name after its own; so does one that holds something else than most.
--
-- All of it runs in one transaction. A table that stays busy for 2 seconds stops it with nothing
-- changed, and it can be run again. The app and the worker from before it go on working meanwhile:
-- what somebody may do comes from their roles, wherever a role belongs, and the new column has a
-- default. The way back is packages/db/migrations-reverse/0105_join_roles.down.sql.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "restro"."venues" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."log_entries" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" ADD COLUMN "pin_seen_by" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" ADD CONSTRAINT "staff_members_pin_seen_by" CHECK (array_position("restro"."staff_members"."pin_seen_by", null) is null and (cardinality("restro"."staff_members"."pin_seen_by") = 0 or array_to_string("restro"."staff_members"."pin_seen_by", ',') ~ '^(sm_[0-9A-Za-z]+|gone)(,(sm_[0-9A-Za-z]+|gone))*$'));--> statement-breakpoint
-- 1. Which role becomes which. The oldest of the biggest group stays, by venues that are there.
WITH mine AS (
  SELECT r.tenant_id, r.kind, r.id, r.created_at, v.archived_at IS NULL AS open,
    ARRAY(SELECT DISTINCT held.key FROM unnest(r.permissions) AS held(key) ORDER BY 1) AS holds
    FROM "restro"."roles" r
    JOIN "restro"."venues" v ON v.tenant_id = r.tenant_id AND v.id = r.venue_id
    WHERE r.kind IN ('staff', 'manager') AND r.edited_at IS NULL AND r.archived_at IS NULL
), groups AS (
  SELECT DISTINCT ON (tenant_id, kind) tenant_id, kind, holds
    FROM mine
    GROUP BY tenant_id, kind, holds
    ORDER BY tenant_id, kind, count(*) FILTER (WHERE open) DESC, min(created_at), min(id)
), joined AS (
  SELECT mine.tenant_id, mine.id,
    first_value(mine.id) OVER (
      PARTITION BY mine.tenant_id, mine.kind ORDER BY mine.created_at, mine.id
    ) AS into_id
    FROM mine JOIN groups USING (tenant_id, kind, holds)
), people AS (
  UPDATE "restro"."role_assignments" ra
    SET role_id = joined.into_id, updated_at = now(),
      source = 'restro', actor = 'system', job_id = 'roles-joined'
    FROM joined
    WHERE ra.tenant_id = joined.tenant_id AND ra.role_id = joined.id
      AND ra.ended_at IS NULL AND joined.id <> joined.into_id
), tablets AS (
  UPDATE "restro"."shared_devices" sd
    SET role_id = joined.into_id, updated_at = now(),
      source = 'restro', actor = 'system', job_id = 'roles-joined'
    FROM joined
    WHERE sd.tenant_id = joined.tenant_id AND sd.role_id = joined.id
      AND sd.revoked_at IS NULL AND joined.id <> joined.into_id
)
UPDATE "restro"."roles" r
  SET venue_id = CASE WHEN r.id = joined.into_id THEN NULL ELSE r.venue_id END,
    archived_at = CASE WHEN r.id = joined.into_id THEN NULL ELSE now() END,
    version = r.version + 1, updated_at = now(),
    source = 'restro', actor = 'system', job_id = 'roles-joined'
  FROM joined
  WHERE r.tenant_id = joined.tenant_id AND r.id = joined.id;--> statement-breakpoint
-- 2. What stays apart carries its venue's name.
UPDATE "restro"."roles" r
  SET name = r.name || ' (' || btrim(left(btrim(v.name), 100)) || ')',
    version = r.version + 1, updated_at = now(),
    source = 'restro', actor = 'system', job_id = 'roles-joined'
  FROM "restro"."venues" v
  WHERE v.tenant_id = r.tenant_id AND v.id = r.venue_id
    AND r.kind IN ('staff', 'manager') AND r.archived_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "roles_organization_shipped_unique" ON "restro"."roles" USING btree ("tenant_id","kind") WHERE "restro"."roles"."kind" in ('manager', 'staff') and "restro"."roles"."venue_id" is null and "restro"."roles"."archived_at" is null;--> statement-breakpoint
-- 3. Who has been shown the PINs people have now, from the Log. An entry that names nobody showed the
-- PINs of its venue's whole team. Somebody who has left since is `gone`.
UPDATE "restro"."staff_members" sm
  SET pin_seen_by = shown.seen_by
  FROM (
    SELECT person.tenant_id, person.id,
      array_agg(DISTINCT coalesce(viewer.id, 'gone') ORDER BY coalesce(viewer.id, 'gone')) AS seen_by
      FROM "restro"."staff_members" person
      JOIN "restro"."log_entries" l
        ON l.tenant_id = person.tenant_id AND l.kind = 'pin.revealed'
          AND l.at >= person.pin_set_at AND l.actor LIKE 'user:%'
      LEFT JOIN "restro"."staff_members" viewer
        ON viewer.tenant_id = l.tenant_id AND 'user:' || viewer.user_id = l.actor
          AND viewer.archived_at IS NULL
      WHERE person.pin_hmac IS NOT NULL
        AND viewer.id IS DISTINCT FROM person.id
        AND (
          l.details ->> 'staffMemberId' = person.id
          OR l.details ->> 'staffMemberId' IS NULL AND EXISTS (
            SELECT 1 FROM "restro"."role_assignments" ra
              WHERE ra.tenant_id = person.tenant_id AND ra.staff_member_id = person.id
                AND ra.venue_id = l.venue_id
          )
        )
      GROUP BY person.tenant_id, person.id
  ) AS shown
  WHERE sm.tenant_id = shown.tenant_id AND sm.id = shown.id;--> statement-breakpoint
ALTER TABLE "restro"."log_entries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."staff_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."shared_devices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."roles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."venues" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
