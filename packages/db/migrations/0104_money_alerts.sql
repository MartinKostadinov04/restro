-- Permissions in the roles Restro ships (#1275; the plan for permissions, §4 and "New
-- permissions later"). Written by hand: roles are rows, so no schema change gives a role a tick.
--   1. `payments.alerts` (new, version 3 of the list): the phones the money alerts ring. Until now
--      they were chosen by the kind of role: Owner, Admin and a venue's Owner, edited or not. Those
--      roles get the tick, right after `payments.dispute`, where the list has it;
--   2. `payments.todo_see`, `payments.see`, `records.night` and `records.past` in "Shared tablet":
--      with nobody named a tablet was shown what waits about money, and the end of each night with
--      its payments and no tips, before the list said so. Right after `calls.push`, where the role is
--      made with them; one it already holds stays where it is.
-- Every other role is left alone: there the new permission arrives unticked.
-- Additive, and a second run changes nothing. The code from before it skips a permission it doesn't
-- know, and for that code a tablet's role gives no more than Staff hold.
-- Row-level security is forced on the owner too, so it is lifted for these statements
-- (packages/db/CLAUDE.md, "Backfills").
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "restro"."roles" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "restro"."roles"
  SET "permissions" = CASE
        WHEN array_position("permissions", 'payments.dispute') IS NULL
          THEN "permissions" || ARRAY['payments.alerts']
        ELSE "permissions"[1:array_position("permissions", 'payments.dispute')]
          || ARRAY['payments.alerts']
          || "permissions"[array_position("permissions", 'payments.dispute') + 1:]
      END,
      -- What an edited role was last shown stays as it is: it may still have other new ones to see.
      "catalogue_seen" = CASE
        WHEN "edited_at" IS NULL THEN greatest("catalogue_seen", 3)
        ELSE "catalogue_seen"
      END,
      "version" = "version" + 1
  WHERE "kind" IN ('owner', 'admin', 'venue_owner') AND "archived_at" IS NULL
    AND NOT "permissions" @> ARRAY['payments.alerts'];--> statement-breakpoint
UPDATE "restro"."roles"
  SET "permissions" =
        "permissions"[1:coalesce(array_position("permissions", 'calls.push'), cardinality("permissions"))]
          || ARRAY(
            SELECT shown.key
            FROM unnest(ARRAY['payments.todo_see', 'payments.see', 'records.night', 'records.past'])
              WITH ORDINALITY AS shown(key, place)
            WHERE shown.key <> ALL ("permissions")
            ORDER BY shown.place
          )
          || "permissions"[coalesce(array_position("permissions", 'calls.push'), cardinality("permissions")) + 1:],
      "version" = "version" + 1
  WHERE "kind" = 'shared_tablet' AND "archived_at" IS NULL
    AND NOT "permissions" @> ARRAY['payments.todo_see', 'payments.see', 'records.night', 'records.past'];--> statement-breakpoint
ALTER TABLE "restro"."roles" FORCE ROW LEVEL SECURITY;
