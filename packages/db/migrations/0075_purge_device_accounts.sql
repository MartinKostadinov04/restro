-- A purged venue's bar tablets lose their own sign-in accounts with it (#863, follow-up to D153 /
-- #311; D83, D67). Hand-written (a drizzle-kit "custom" migration): one function, nothing else.
--
-- A tablet paired with a one-time code holds a Better Auth user of its own: the name
-- "Restro device", an email on the reserved `@devices.restro.invalid` domain, one `member` row in
-- the organisation, its sessions. Its device row names it (`shared_devices.account_user_id`, ON
-- DELETE RESTRICT, migration 0074). The purge role may delete no `auth_*` row (table-access.ts),
-- so until now a venue purge erased the device rows and left the accounts behind.
--
-- `restro.purge_device_accounts` is the second SECURITY DEFINER function in `restro`, after
-- 0029's guest lookup, and follows its conventions: the search path is pinned and every name is
-- schema-qualified, so nothing a caller creates can stand in; PUBLIC loses EXECUTE here, and its
-- one grantee (restro_purge) comes from src/table-access.ts (`ROUTINE_ACCESS`) through `db:roles`.
-- tests/rls-guard.test.ts pins it exactly.
--
-- Callers pass a venue, never account ids, and it refuses (raises, erasing nothing) unless:
--   - it runs in that tenant's own scope (`app.tenant_id`, as `withTenantPurge` sets it): the
--     tenant tables' policies hold the owner too (FORCE row-level security), so the tenant it
--     reads is the tenant it was asked about, with or without BYPASSRLS;
--   - the venue is that tenant's and in the bin (`archived_at`), the state `purgeVenue` requires.
-- It then erases the venue's device rows in one statement, keeping the accounts they named, and
-- of those accounts erases only the ones that are still plainly a tablet's: the device email, a
-- member of no organisation but this one, named by no device row anywhere, and by no staff
-- member, operator or push subscription, and the inviter of no invitation (a staff or owner
-- account never passes: it has no device email, and a staff row besides). Any other account is
-- skipped, never an error, so a venue purge is not held up by an account that is not a tablet's to
-- erase. Its sessions, sign-in accounts and member rows go with it by their ON DELETE CASCADE
-- keys; every key into `auth_user` that is not CASCADE (staff_members, operators,
-- push_subscriptions, shared_devices: all RESTRICT) is one of the checks above, so the delete
-- never aborts on one this transaction can see. (An owner held to row-level security sees only
-- this tenant's rows of the tenant tables; a row of another tenant naming the account would still
-- stop it by its RESTRICT key, failing the purge rather than erasing.) It answers how many users
-- it erased.
CREATE FUNCTION "restro"."purge_device_accounts"(tenant_id text, venue_id text)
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
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION "restro"."purge_device_accounts"(text, text) FROM PUBLIC;
