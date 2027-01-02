// Guard against future tables that forget tenant isolation (brief S1-03, case 6). It reads the
// live catalog after `pnpm db:migrate`, so it checks what the migrations really did:
// - every table with a tenant_id column (and the tenant root) has ENABLE + FORCE row-level
//   security and policies that all test app.tenant_id, for reading and for writing;
// - a table without tenant_id must be declared `system` in src/table-access.ts, and every
//   table there must exist (so a new table cannot dodge the check by not having tenant_id);
// - no view in `restro` runs with its owner's rights (security_invoker) and no materialized view
//   exists there: each would read past row-level security;
// - the three SECURITY DEFINER functions, D121's guest lookup by table-code hash, the venue
//   purge's erasing of its tablets' accounts (#863) and the daily erasing of the tablet accounts a
//   refused pairing left behind (#935), are pinned exactly (body, search path, return type, their
//   only caller: restro_app for the first, restro_purge for the other two, PUBLIC revoked from
//   all): any other, or any change to them, fails here first.
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_SCHEMA, TABLE_ACCESS, type TableAccess } from '../src/table-access'
import { hasDatabase, openOwnerPool } from './database'

const TENANT_PREDICATE = "current_setting('app.tenant_id'"

interface TableRow {
  name: string
  hasTenantId: boolean
  rls: boolean
  forced: boolean
}

interface PolicyRow {
  table: string
  policy: string
  command: string
  using: string | null
  check: string | null
}

interface DefinerRow {
  signature: string
  language: string
  volatility: string
  config: string[] | null
  result: string
  body: string
  ownerBypassesRls: boolean
  callers: string[]
}

/** Migration 0029's lookup body, whitespace collapsed. Changing it is a guardrail change (D67). */
const GUEST_LOOKUP_BODY =
  "SELECT t.tenant_id, t.venue_id, t.id, t.code_generation, CASE WHEN v.archived_at IS NOT NULL OR v.unpublished_at IS NOT NULL THEN 'venue_not_live' WHEN t.hidden OR a.hidden OR a.archived_at IS NOT NULL THEN 'hidden' ELSE 'live' END FROM restro.tables AS t JOIN restro.areas AS a ON a.tenant_id = t.tenant_id AND a.id = t.area_id JOIN restro.venues AS v ON v.tenant_id = t.tenant_id AND v.id = t.venue_id WHERE t.qr_code_hash = code_hash AND t.archived_at IS NULL AND NOT t.is_payment_table"

/**
 * Migration 0075's body, whitespace collapsed (#863), as migration 0077 narrowed it: it erases the
 * push subscriptions of exactly the accounts it erases (#873's note, #935). It may erase
 * `auth_user` rows, which no role may delete otherwise: changing it is a guardrail change (D67).
 */
const DEVICE_ACCOUNTS_BODY =
  "DECLARE account_ids text[]; erased integer; BEGIN IF purge_device_accounts.tenant_id IS NULL OR purge_device_accounts.venue_id IS NULL OR purge_device_accounts.tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('app.tenant_id', true), '') THEN RAISE EXCEPTION 'purge_device_accounts: not called in the scope of tenant %', purge_device_accounts.tenant_id USING ERRCODE = 'insufficient_privilege'; END IF; IF NOT EXISTS ( SELECT 1 FROM restro.venues AS v WHERE v.tenant_id = purge_device_accounts.tenant_id AND v.id = purge_device_accounts.venue_id AND v.archived_at IS NOT NULL ) THEN RAISE EXCEPTION 'purge_device_accounts: venue % of tenant % is not in the bin', purge_device_accounts.venue_id, purge_device_accounts.tenant_id USING ERRCODE = 'object_not_in_prerequisite_state'; END IF; WITH gone AS ( DELETE FROM restro.shared_devices AS d WHERE d.tenant_id = purge_device_accounts.tenant_id AND d.venue_id = purge_device_accounts.venue_id RETURNING d.account_user_id ) SELECT coalesce(array_agg(gone.account_user_id) FILTER (WHERE gone.account_user_id IS NOT NULL), '{}') INTO account_ids FROM gone; DELETE FROM restro.push_subscriptions AS p WHERE p.tenant_id = purge_device_accounts.tenant_id AND p.user_id IN ( SELECT u.id FROM restro.auth_user AS u WHERE u.id = ANY (account_ids) AND u.email LIKE '%@devices.restro.invalid' AND NOT EXISTS ( SELECT 1 FROM restro.auth_member AS m WHERE m.user_id = u.id AND m.organization_id <> purge_device_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id) AND NOT EXISTS ( SELECT 1 FROM restro.push_subscriptions AS q WHERE q.user_id = u.id AND q.tenant_id <> purge_device_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id) ); WITH users AS ( DELETE FROM restro.auth_user AS u WHERE u.id = ANY (account_ids) AND u.email LIKE '%@devices.restro.invalid' AND NOT EXISTS ( SELECT 1 FROM restro.auth_member AS m WHERE m.user_id = u.id AND m.organization_id <> purge_device_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.push_subscriptions AS p WHERE p.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id) RETURNING u.id ) SELECT count(*)::integer INTO erased FROM users; RETURN erased; END"

/**
 * Migration 0077's body, whitespace collapsed (#935): the tablet accounts a refused pairing left
 * behind, more than a day old. It may erase `auth_user` rows, which no role may delete otherwise:
 * changing it is a guardrail change (D67).
 */
const ORPHAN_DEVICE_ACCOUNTS_BODY =
  "DECLARE erased integer; BEGIN IF purge_orphan_device_accounts.tenant_id IS NULL OR purge_orphan_device_accounts.tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('app.tenant_id', true), '') THEN RAISE EXCEPTION 'purge_orphan_device_accounts: not called in the scope of tenant %', purge_orphan_device_accounts.tenant_id USING ERRCODE = 'insufficient_privilege'; END IF; WITH users AS ( DELETE FROM restro.auth_user AS u WHERE u.id IN ( SELECT m.user_id FROM restro.auth_member AS m WHERE m.organization_id = purge_orphan_device_accounts.tenant_id ) AND u.email LIKE '%@devices.restro.invalid' AND u.created_at < pg_catalog.now() - interval '1 day' AND NOT EXISTS ( SELECT 1 FROM restro.auth_member AS m WHERE m.user_id = u.id AND m.organization_id <> purge_orphan_device_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.push_subscriptions AS p WHERE p.user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id) RETURNING u.id ) SELECT count(*)::integer INTO erased FROM users; RETURN erased; END"

/**
 * Migration 0106's body, whitespace collapsed (#1280): the accounts people's own phones signed in
 * with, once the person is erased. It may erase `auth_user` rows, which no role may delete
 * otherwise: changing it is a guardrail change (D67).
 */
const PHONE_ACCOUNTS_BODY =
  "DECLARE account_ids text[]; erased integer; BEGIN IF purge_phone_accounts.tenant_id IS NULL OR purge_phone_accounts.tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('app.tenant_id', true), '') THEN RAISE EXCEPTION 'purge_phone_accounts: not called in the scope of tenant %', purge_phone_accounts.tenant_id USING ERRCODE = 'insufficient_privilege'; END IF; SELECT coalesce(array_agg(u.id), '{}') INTO account_ids FROM restro.auth_user AS u WHERE u.id IN ( SELECT m.user_id FROM restro.auth_member AS m WHERE m.organization_id = purge_phone_accounts.tenant_id ) AND u.email LIKE '%@people.restro.invalid' AND NOT EXISTS ( SELECT 1 FROM restro.auth_member AS m WHERE m.user_id = u.id AND m.organization_id <> purge_phone_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.staff_members AS sm WHERE sm.user_id = u.id) AND NOT EXISTS ( SELECT 1 FROM restro.person_phones AS pp JOIN restro.auth_passkey AS k ON k.id = pp.passkey_id WHERE k.user_id = u.id ) AND NOT EXISTS (SELECT 1 FROM restro.shared_devices AS s WHERE s.account_user_id = u.id) AND NOT EXISTS (SELECT 1 FROM restro.operators AS o WHERE o.user_id = u.id) AND NOT EXISTS ( SELECT 1 FROM restro.push_subscriptions AS p WHERE p.user_id = u.id AND p.tenant_id <> purge_phone_accounts.tenant_id ) AND NOT EXISTS (SELECT 1 FROM restro.auth_invitation AS i WHERE i.inviter_id = u.id); DELETE FROM restro.push_subscriptions AS p WHERE p.tenant_id = purge_phone_accounts.tenant_id AND p.user_id = ANY (account_ids); WITH users AS ( DELETE FROM restro.auth_user AS u WHERE u.id = ANY (account_ids) RETURNING u.id ) SELECT count(*)::integer INTO erased FROM users; RETURN erased; END"

describe.skipIf(!hasDatabase)('row-level security guard', () => {
  const access: Record<string, TableAccess> = TABLE_ACCESS
  let owner: pg.Pool
  let tables: TableRow[]
  let policies: PolicyRow[]

  beforeAll(async () => {
    owner = await openOwnerPool()
    tables = (
      await owner.query<TableRow>(
        `select c.relname as name,
                exists (select 1 from pg_attribute a where a.attrelid = c.oid
                        and a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped)
                  as "hasTenantId",
                c.relrowsecurity as rls, c.relforcerowsecurity as forced
         from pg_class c
         where c.relnamespace = $1::regnamespace and c.relkind in ('r', 'p', 'f')
         order by 1`,
        [APP_SCHEMA],
      )
    ).rows
    policies = (
      await owner.query<PolicyRow>(
        `select tablename as table, policyname as policy, cmd as command, qual as using,
                with_check as check
         from pg_policies where schemaname = $1`,
        [APP_SCHEMA],
      )
    ).rows
  })

  afterAll(async () => {
    await owner?.end()
  })

  it('finds the tables of this stage (the guard is looking at a migrated database)', () => {
    expect(tables.map((table) => table.name)).toEqual(
      expect.arrayContaining([
        'tenants',
        'venues',
        'templates',
        'worker_heartbeats',
        // Stage 2 document tables (brief S2-01).
        'integrations',
        'barsy_venues',
        'menus',
        'nodes',
        'placement_removals',
        'placements',
        'field_values',
        'source_records',
        'source_links',
        'events',
        'job_runs',
        'places',
        'assets',
        // Publish records (brief S3-01a).
        'snapshots',
        'publish_pointers',
        'item_first_published',
        // The venue's tag list (brief S3-06).
        'tags',
        // A venue's attributes and its translated option headings (0103).
        'attributes',
        'option_headings',
        // Adjustments 01 (T79): areas, tables and routing (0020, 0021), address histories (0022),
        // the purge's records (0023).
        'areas',
        'tables',
        'menu_routes',
        'venue_slug_history',
        'organization_slug_history',
        'tombstones',
        'purge_log',
      ]),
    )
  })

  it('every table is declared in src/table-access.ts, and every declared table exists', () => {
    expect(tables.map((table) => table.name).sort()).toEqual(Object.keys(access).sort())
  })

  it('only tables declared `system` lack tenant isolation, and they have no tenant_id', () => {
    for (const table of tables) {
      const tenancy = access[table.name]?.tenancy
      if (tenancy === 'system') {
        expect(table.hasTenantId, `${table.name} is declared system but has tenant_id`).toBe(false)
      } else if (tenancy !== 'tenant-root') {
        expect(table.hasTenantId, `${table.name} has no tenant_id column`).toBe(true)
      }
    }
  })

  it('every table with tenant_id, and the tenant root, has FORCE RLS and tenant policies', () => {
    const isolated = tables.filter(
      (table) => table.hasTenantId || access[table.name]?.tenancy === 'tenant-root',
    )
    expect(isolated.length).toBeGreaterThan(0)
    const failures: string[] = []
    for (const table of isolated) {
      if (!table.rls) failures.push(`${table.name}: row-level security is not enabled`)
      if (!table.forced) failures.push(`${table.name}: row-level security is not FORCED`)
      const own = policies.filter((policy) => policy.table === table.name)
      if (own.length === 0) failures.push(`${table.name}: has no policy`)
      for (const policy of own) {
        const reads = ['ALL', 'SELECT', 'UPDATE', 'DELETE'].includes(policy.command)
        const writes = ['ALL', 'INSERT', 'UPDATE'].includes(policy.command)
        if (reads && !policy.using?.includes(TENANT_PREDICATE)) {
          failures.push(`${table.name}.${policy.policy}: USING does not test app.tenant_id`)
        }
        if (writes && !policy.check?.includes(TENANT_PREDICATE)) {
          failures.push(`${table.name}.${policy.policy}: WITH CHECK does not test app.tenant_id`)
        }
      }
    }
    expect(failures).toEqual([])
  })

  it('no view or materialized view can read past RLS', async () => {
    const { rows } = await owner.query<{ problem: string }>(
      `select 'view ' || c.relname || ' is not security_invoker' as problem
       from pg_class c
       where c.relnamespace = $1::regnamespace and c.relkind = 'v'
         and not coalesce('security_invoker=true' = any(c.reloptions)
                          or 'security_invoker=on' = any(c.reloptions), false)
       union all
       select 'materialized view ' || c.relname from pg_class c
       where c.relnamespace = $1::regnamespace and c.relkind = 'm'`,
      [APP_SCHEMA],
    )
    expect(rows.map((row) => row.problem)).toEqual([])
  })

  it('the only SECURITY DEFINER functions are the pinned guest lookup (D121) and the three account purges (#863, #935, #1280)', async () => {
    const { rows } = await owner.query<DefinerRow>(
      `select p.oid::regprocedure::text as signature, l.lanname as language,
              p.provolatile as volatility, p.proconfig as config,
              pg_get_function_result(p.oid) as result,
              btrim(regexp_replace(p.prosrc, '\\s+', ' ', 'g')) as body,
              o.rolsuper or o.rolbypassrls as "ownerBypassesRls",
              coalesce((select array_agg(g.rolname::text order by g.rolname)
                        from aclexplode(p.proacl) a
                        left join pg_roles g on g.oid = a.grantee
                        where a.grantee <> p.proowner and a.privilege_type = 'EXECUTE'),
                       array['PUBLIC (default)']) as callers
       from pg_proc p
       join pg_language l on l.oid = p.prolang
       join pg_roles o on o.oid = p.proowner
       where p.pronamespace = $1::regnamespace and p.prosecdef
       order by p.oid::regprocedure::text`,
      [APP_SCHEMA],
    )
    expect(rows).toEqual([
      {
        signature: 'restro.guest_table_by_code_hash(text)',
        language: 'sql',
        volatility: 's',
        config: ['search_path=pg_catalog, restro'],
        result:
          'TABLE(tenant_id text, venue_id text, table_id text, code_generation integer, state text)',
        body: GUEST_LOOKUP_BODY,
        // It reads `tables` across tenants: an owner held to RLS would find nothing (on Supabase
        // the owner is `postgres`, which has BYPASSRLS).
        ownerBypassesRls: true,
        callers: ['restro_app'],
      },
      {
        signature: 'restro.purge_device_accounts(text,text)',
        language: 'plpgsql',
        volatility: 'v',
        config: ['search_path=pg_catalog, restro'],
        result: 'integer',
        body: DEVICE_ACCOUNTS_BODY,
        // It needs no BYPASSRLS (it refuses unless `app.tenant_id` is its tenant, and the policies
        // then show it that tenant's rows); the owner is the same as the lookup's.
        ownerBypassesRls: true,
        // The purge role alone (D83): not the app, not PUBLIC.
        callers: ['restro_purge'],
      },
      {
        signature: 'restro.purge_orphan_device_accounts(text)',
        language: 'plpgsql',
        volatility: 'v',
        config: ['search_path=pg_catalog, restro'],
        result: 'integer',
        body: ORPHAN_DEVICE_ACCOUNTS_BODY,
        // Like the venue purge's: it refuses unless `app.tenant_id` is its tenant.
        ownerBypassesRls: true,
        // The purge role alone (D83): not the app, not PUBLIC.
        callers: ['restro_purge'],
      },
      {
        signature: 'restro.purge_phone_accounts(text)',
        language: 'plpgsql',
        volatility: 'v',
        config: ['search_path=pg_catalog, restro'],
        result: 'integer',
        body: PHONE_ACCOUNTS_BODY,
        // Like the two before it: it refuses unless `app.tenant_id` is its tenant.
        ownerBypassesRls: true,
        // The purge role alone (D83): not the app, not PUBLIC.
        callers: ['restro_purge'],
      },
    ])
  })

  it('catches a tenant table created without FORCE RLS (self-test on a scratch table)', async () => {
    // Proves the catalog query above would see a forgotten table: create one in a transaction
    // that is rolled back, so nothing is left behind.
    const client = await owner.connect()
    try {
      await client.query('begin')
      await client.query(
        'create table restro.guard_probe (id text primary key, tenant_id text not null)',
      )
      await client.query('alter table restro.guard_probe enable row level security')
      const { rows } = await client.query<{ forced: boolean; policies: number }>(
        `select c.relforcerowsecurity as forced,
                (select count(*)::int from pg_policies p
                 where p.schemaname = 'restro' and p.tablename = c.relname) as policies
         from pg_class c where c.oid = 'restro.guard_probe'::regclass`,
      )
      expect(rows[0]).toEqual({ forced: false, policies: 0 })
      await client.query("select restro.enable_tenant_rls('restro.guard_probe')")
      const after = await client.query<{ forced: boolean; using: string; check: string }>(
        `select c.relforcerowsecurity as forced, p.qual as using, p.with_check as check
         from pg_class c join pg_policies p on p.schemaname = 'restro' and p.tablename = c.relname
         where c.oid = 'restro.guard_probe'::regclass`,
      )
      expect(after.rows[0]?.forced).toBe(true)
      expect(after.rows[0]?.using).toContain(TENANT_PREDICATE)
      expect(after.rows[0]?.check).toContain(TENANT_PREDICATE)
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
})
