-- The daily purge erases the tablet accounts a refused pairing left behind (#935, option A;
-- follow-up to #873 and #863; D153, D83, D67). Hand-written (a drizzle-kit "custom" migration):
-- one new function, and 0075's function narrowed. Numbered 0078 by the branching manager: 0077
-- belongs to another branch, so the gap is expected until it lands.
--
-- 1. `restro.purge_orphan_device_accounts(tenant_id)`.
--
-- Pairing a tablet runs `device.code_try`, then `device.pair` a few milliseconds later. In between,
-- Better Auth makes the tablet's own user, its member row and its session on its own connection,
-- outside `device.pair`'s transaction. When `device.pair` refuses in that gap (the code ran out,
-- was cancelled, paired by another tablet, locked by wrong tries, the venue binned, a database
-- failure), the user is left behind with no `shared_devices` row: inert, but nothing names it, so
-- the venue purge (0075) can never find it, and the app may delete no account (D83).
--
-- The function is the third SECURITY DEFINER function in `restro` and follows 0075's conventions
-- exactly: the search path is pinned and every name is schema-qualified; PUBLIC loses EXECUTE
-- here, and its one grantee (restro_purge) comes from src/table-access.ts (`ROUTINE_ACCESS`)
-- through `db:roles`; tests/rls-guard.test.ts pins it. It refuses (raises, erasing nothing) unless
-- it runs in that tenant's own scope (`app.tenant_id`, as `withTenantPurge` sets it).
--
-- It erases the organisation's accounts that are plainly a refused pairing's leftovers, and no
-- other: a member of this organisation and of no other, the device email, created more than a day
-- ago, named by no device row anywhere, and by no staff member, operator or push subscription,
-- and the inviter of no invitation. The day keeps it off a pairing in flight (the user exists a few
-- milliseconds before its device row), and `shared_devices`' RESTRICT key backs that up. Its
-- sessions, sign-in accounts and member rows go with it by their ON DELETE CASCADE keys; every
-- other key into `auth_user` (staff_members, operators, push_subscriptions, shared_devices: all
-- RESTRICT) is one of the checks above. It answers how many users it erased. The purge's daily
-- tick calls it for every organisation.
CREATE FUNCTION "restro"."purge_orphan_device_accounts"(tenant_id text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, restro
AS $$
DECLARE
  erased integer;
BEGIN
  IF purge_orphan_device_accounts.tenant_id IS NULL
     OR purge_orphan_device_accounts.tenant_id
          IS DISTINCT FROM nullif(pg_catalog.current_setting('app.tenant_id', true), '') THEN
    RAISE EXCEPTION 'purge_orphan_device_accounts: not called in the scope of tenant %',
      purge_orphan_device_accounts.tenant_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  WITH users AS (
    DELETE FROM restro.auth_user AS u
    WHERE u.id IN (
        SELECT m.user_id FROM restro.auth_member AS m
        WHERE m.organization_id = purge_orphan_device_accounts.tenant_id
      )
      AND u.email LIKE '%@devices.restro.invalid'
      AND u.created_at < pg_catalog.now() - interval '1 day'
      AND NOT EXISTS (
        SELECT 1 FROM restro.auth_member AS m
        WHERE m.user_id = u.id AND m.organization_id <> purge_orphan_device_accounts.tenant_id
      )
      AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.push_subscriptions AS p WHERE p.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id)
    RETURNING u.id
  )
  SELECT count(*)::integer INTO erased FROM users;
  RETURN erased;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "restro"."purge_orphan_device_accounts"(text) FROM PUBLIC;--> statement-breakpoint
-- 2. `restro.purge_device_accounts(tenant_id, venue_id)` (0075) erases the push subscriptions of
-- exactly the accounts it erases (#873's note). Until now the venue purge erased the push
-- subscriptions of every account the venue's device rows named, before the function decided which
-- accounts to erase, so an account it then kept (a staff member's, say) lost its subscriptions all
-- the same. The purge role cannot read `auth_*`, so only the function can tell which accounts pass;
-- it now erases, in this tenant, the push subscriptions of the accounts that pass every other
-- check, then the accounts exactly as before. Same signature, so its grant and PUBLIC's revoke stay.
CREATE OR REPLACE FUNCTION "restro"."purge_device_accounts"(tenant_id text, venue_id text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, restro
AS $$
DECLARE
  account_ids text[];
  erased integer;
BEGIN
  IF purge_device_accounts.tenant_id IS NULL
     OR purge_device_accounts.venue_id IS NULL
     OR purge_device_accounts.tenant_id
          IS DISTINCT FROM nullif(pg_catalog.current_setting('app.tenant_id', true), '') THEN
    RAISE EXCEPTION 'purge_device_accounts: not called in the scope of tenant %',
      purge_device_accounts.tenant_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM restro.venues AS v
    WHERE v.tenant_id = purge_device_accounts.tenant_id
      AND v.id = purge_device_accounts.venue_id
      AND v.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'purge_device_accounts: venue % of tenant % is not in the bin',
      purge_device_accounts.venue_id, purge_device_accounts.tenant_id
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  WITH gone AS (
    DELETE FROM restro.shared_devices AS d
    WHERE d.tenant_id = purge_device_accounts.tenant_id
      AND d.venue_id = purge_device_accounts.venue_id
    RETURNING d.account_user_id
  )
  SELECT coalesce(array_agg(gone.account_user_id) FILTER (WHERE gone.account_user_id IS NOT NULL),
                  '{}')
  INTO account_ids
  FROM gone;

  DELETE FROM restro.push_subscriptions AS p
  WHERE p.tenant_id = purge_device_accounts.tenant_id
    AND p.user_id IN (
      SELECT u.id FROM restro.auth_user AS u
      WHERE u.id = ANY (account_ids)
        AND u.email LIKE '%@devices.restro.invalid'
        AND NOT EXISTS (
          SELECT 1 FROM restro.auth_member AS m
          WHERE m.user_id = u.id AND m.organization_id <> purge_device_accounts.tenant_id
        )
        AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id)
        AND NOT EXISTS (
          SELECT 1 FROM restro.push_subscriptions AS q
          WHERE q.user_id = u.id AND q.tenant_id <> purge_device_accounts.tenant_id
        )
        AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id)
    );

  WITH users AS (
    DELETE FROM restro.auth_user AS u
    WHERE u.id = ANY (account_ids)
      AND u.email LIKE '%@devices.restro.invalid'
      AND NOT EXISTS (
        SELECT 1 FROM restro.auth_member AS m
        WHERE m.user_id = u.id AND m.organization_id <> purge_device_accounts.tenant_id
      )
      AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.push_subscriptions AS p WHERE p.user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id)
    RETURNING u.id
  )
  SELECT count(*)::integer INTO erased FROM users;
  RETURN erased;
END
$$;
