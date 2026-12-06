// Integration tests on a real Postgres for `restro.purge_orphan_device_accounts` (migration 0077;
// #935, follow-up to #873 and #863; D153, D83): called by restro_purge inside `withTenantPurge`,
// as the purge's daily tick calls it, it erases the organisation's tablet accounts that a refused
// pairing left behind (no device row names them) once they are more than a day old, with their
// sessions, sign-in accounts and member rows, and keeps every account that is not plainly such a
// leftover of this organisation. It raises outside the tenant's scope; only restro_purge may call
// it. And it works with an owner held to row-level security, as 0075's function does.
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPool, type DbPool } from '../src'
import { withTenantPurge } from '../src/purge'
import {
  appDatabaseUrl,
  cleanUp,
  databaseError,
  hasDatabase,
  openOwnerPool,
  purgeDatabaseUrl,
  testId,
  testPublicId,
  testSlug,
} from './database'

const SEED = ['restro', 'system', 'test-seed'] as const
const HEX64 = 'e'.repeat(64)
const DEVICE_EMAIL = () => `device-${testId('x').slice(-12)}@devices.restro.invalid`
/** Made a little over a day ago: due. */
const OLD = "now() - interval '1 day 1 hour'"
/** Made an hour ago: a pairing that may still be in flight. */
const RECENT = "now() - interval '1 hour'"

describe.skipIf(!hasDatabase)('restro.purge_orphan_device_accounts (migration 0077)', () => {
  const tenantA = testId('tn')
  const tenantB = testId('tn')
  const venueA = testId('vn')
  const users: string[] = []
  let owner: pg.Pool
  let purgePool: DbPool

  const callAs = (tenantId: string, arg: string) =>
    withTenantPurge(purgePool, tenantId, async (tx) => {
      // The call exactly as the daily tick in the worker's purge makes it.
      const { rows } = await tx.execute<{ erased: number }>(
        sql`select restro.purge_orphan_device_accounts(${arg}) as erased`,
      )
      return rows[0]?.erased
    })

  async function user(
    email: string,
    orgs: readonly string[],
    createdAt: string,
    role = 'member',
  ): Promise<string> {
    const id = testId('us')
    users.push(id)
    await owner.query(
      `insert into restro.auth_user (id, name, email, created_at)
       values ($1, 'Restro device', $2, ${createdAt})`,
      [id, email],
    )
    for (const org of orgs) {
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [testId('mb'), org, id, role],
      )
    }
    await owner.query(
      `insert into restro.auth_session (id, expires_at, token, user_id)
       values ($1, now() + interval '1 year', $2, $3)`,
      [testId('se'), testId('tk'), id],
    )
    await owner.query(
      "insert into restro.auth_account (id, account_id, provider_id, user_id) values ($1, $2, 'device', $2)",
      [testId('ac'), id],
    )
    return id
  }

  const count = async (table: string, column: string, id: string) =>
    (
      await owner.query<{ n: number }>(
        `select count(*)::int as n from restro.${table} where ${column} = $1`,
        [id],
      )
    ).rows[0]?.n
  const authRows = async (id: string) => ({
    user: await count('auth_user', 'id', id),
    sessions: await count('auth_session', 'user_id', id),
    members: await count('auth_member', 'user_id', id),
    accounts: await count('auth_account', 'user_id', id),
  })
  const GONE = { user: 0, sessions: 0, members: 0, accounts: 0 }

  beforeAll(async () => {
    owner = await openOwnerPool()
    purgePool = createPool(purgeDatabaseUrl(), { max: 1 })
    for (const tenant of [tenantA, tenantB]) {
      await owner.query('insert into restro.tenants (id, name) values ($1, $2)', [tenant, 'Club'])
      await owner.query(
        "insert into restro.auth_organization (id, name, slug) values ($1, 'Club', $1)",
        [tenant],
      )
    }
    await owner.query(
      'insert into restro.venues (id, tenant_id, name, slug, public_id) values ($1, $2, $3, $4, $5)',
      [venueA, tenantA, 'Venue', testSlug('orphan-purge'), testPublicId()],
    )
  })

  afterAll(async () => {
    if (owner) {
      await owner.query('delete from restro.operators where user_id = any($1)', [users])
      await owner.query('delete from restro.auth_invitation where inviter_id = any($1)', [users])
      await cleanUp(owner, { tenants: [tenantA, tenantB] })
      await owner.query('delete from restro.auth_user where id = any($1)', [users])
      await owner.query('delete from restro.auth_organization where id = any($1)', [
        [tenantA, tenantB],
      ])
      await owner.end()
    }
    await purgePool?.end()
  })

  it("erases this organisation's orphaned tablet accounts over a day old, and keeps every other account", async () => {
    // A refused pairing's leftover, a day and an hour old: erased with its session, member and
    // sign-in account rows.
    const orphan = await user(DEVICE_EMAIL(), [tenantA], OLD)
    // The same, an hour old: a pairing that may still be in flight. Kept.
    const recent = await user(DEVICE_EMAIL(), [tenantA], RECENT)
    // A paired tablet, its device row naming it: kept.
    const paired = await user(DEVICE_EMAIL(), [tenantA], OLD)
    const pairedDevice = testId('dv')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, account_user_id, credential_hash, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, $5, $6, $7, $8, $9)`,
      [pairedDevice, tenantA, venueA, `session-${pairedDevice}`, paired, HEX64, ...SEED],
    )
    // A device email that is a member of another organisation too: kept.
    const twoOrgs = await user(DEVICE_EMAIL(), [tenantA, tenantB], OLD)
    // A device email that is a staff member: kept.
    const staffed = await user(DEVICE_EMAIL(), [tenantA], OLD)
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, 'Staffed', $3, $4, $5, $6)`,
      [testId('sm'), tenantA, staffed, ...SEED],
    )
    // A device email that is an operator: kept.
    const operator = await user(DEVICE_EMAIL(), [tenantA], OLD)
    await owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
      operator,
    ])
    // A device email with a push subscription: kept.
    const subscribed = await user(DEVICE_EMAIL(), [tenantA], OLD)
    await owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, 'https://push.example/orphan', $4, $5, $6, $7, $8)`,
      [tenantA, subscribed, 'f'.repeat(64), 'p'.repeat(60), 'a'.repeat(22), ...SEED],
    )
    // A device email that invited someone: kept.
    const inviter = await user(DEVICE_EMAIL(), [tenantA], OLD)
    await owner.query(
      `insert into restro.auth_invitation (id, organization_id, email, role, expires_at, inviter_id)
       values ($1, $2, 'guest@club.example', 'member', now() + interval '2 days', $3)`,
      [testId('iv'), tenantA, inviter],
    )
    // An owner's account, old, with no device row: not the device email, kept.
    const ownerAccount = await user(
      `owner-${testId('x').slice(-8)}@club.example`,
      [tenantA],
      OLD,
      'owner',
    )
    // The other organisation's leftover: untouched by this organisation's call.
    const foreignOrphan = await user(DEVICE_EMAIL(), [tenantB], OLD)

    expect(await callAs(tenantA, tenantA)).toBe(1)

    expect(await authRows(orphan)).toEqual(GONE)
    for (const kept of [recent, paired, twoOrgs, staffed, operator, subscribed, inviter]) {
      expect((await authRows(kept)).user, kept).toBe(1)
    }
    expect(await authRows(ownerAccount)).toEqual({ user: 1, sessions: 1, members: 1, accounts: 1 })
    expect(await authRows(twoOrgs)).toEqual({ user: 1, sessions: 1, members: 2, accounts: 1 })
    expect(await count('shared_devices', 'id', pairedDevice)).toBe(1)
    expect(await authRows(foreignOrphan)).toEqual({ user: 1, sessions: 1, members: 1, accounts: 1 })

    // A second run finds nothing more; the other organisation's own call takes its leftover, and
    // still not the account that is a member of both.
    expect(await callAs(tenantA, tenantA)).toBe(0)
    expect(await callAs(tenantB, tenantB)).toBe(1)
    expect(await authRows(foreignOrphan)).toEqual(GONE)
    expect((await authRows(twoOrgs)).user).toBe(1)
  })

  it('raises outside the tenant scope, even for the purge role, erasing nothing', async () => {
    const orphan = await user(DEVICE_EMAIL(), [tenantA], OLD)
    // Another tenant's id from this tenant's scope.
    expect(await databaseError(callAs(tenantB, tenantA))).toMatch(
      /not called in the scope of tenant/,
    )
    const purge = new pg.Client({ connectionString: purgeDatabaseUrl() })
    await purge.connect()
    try {
      expect(
        await databaseError(
          purge.query('select restro.purge_orphan_device_accounts($1)', [tenantA]),
        ),
      ).toMatch(/not called in the scope of tenant/)
    } finally {
      await purge.end()
    }
    expect((await authRows(orphan)).user).toBe(1)
    // Tidy for the tests after this one.
    expect(await callAs(tenantA, tenantA)).toBe(1)
  })

  it('is denied to the app role and to PUBLIC', async () => {
    const app = new pg.Client({ connectionString: appDatabaseUrl() })
    await app.connect()
    try {
      await app.query('begin')
      await app.query("select set_config('app.tenant_id', $1, true)", [tenantA])
      expect(
        await databaseError(app.query('select restro.purge_orphan_device_accounts($1)', [tenantA])),
      ).toMatch(/permission denied for function purge_orphan_device_accounts/)
      await app.query('rollback')
    } finally {
      await app.end()
    }
    const { rows } = await owner.query<{
      app: boolean
      purge: boolean
      backup: boolean
      public: boolean
    }>(
      `select has_function_privilege('restro_app', p.oid, 'EXECUTE') as app,
              has_function_privilege('restro_purge', p.oid, 'EXECUTE') as purge,
              coalesce((select has_function_privilege(r.oid, p.oid, 'EXECUTE')
                          from pg_roles r where r.rolname = 'restro_backup'), false) as backup,
              exists (select 1 from aclexplode(p.proacl) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public
         from pg_proc p where p.oid = 'restro.purge_orphan_device_accounts(text)'::regprocedure`,
    )
    expect(rows).toEqual([{ app: false, purge: true, backup: false, public: false }])
  })

  it('works with an owner held to row-level security: the tenant scope is what lets it see', async () => {
    // The local and CI owners bypass row-level security, so this hands the function, for one
    // rolled-back transaction, to a role that does not, with just the privileges its body needs.
    const orphan = await user(DEVICE_EMAIL(), [tenantA], OLD)
    const role = `restro_rls_owner_${testId('x').slice(-12).toLowerCase()}`
    const client = await owner.connect()
    try {
      await client.query('begin')
      await client.query(`create role ${role} nologin nosuperuser nobypassrls`)
      await client.query(`grant usage on schema restro to ${role}`)
      await client.query(
        `grant select on restro.auth_member, restro.shared_devices, restro.staff_members,
                         restro.operators, restro.push_subscriptions, restro.auth_invitation
           to ${role}`,
      )
      await client.query(`grant select, delete on restro.auth_user to ${role}`)
      await client.query(
        `alter function restro.purge_orphan_device_accounts(text) owner to ${role}`,
      )
      const held = await client.query<{ bypass: boolean }>(
        `select o.rolsuper or o.rolbypassrls as bypass from pg_proc p
           join pg_roles o on o.oid = p.proowner
          where p.oid = 'restro.purge_orphan_device_accounts(text)'::regprocedure`,
      )
      expect(held.rows).toEqual([{ bypass: false }])
      // Called as the tick does: restro_purge, in the tenant's scope.
      await client.query('set local role restro_purge')
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantA])
      const erased = await client.query<{ n: number }>(
        'select restro.purge_orphan_device_accounts($1) as n',
        [tenantA],
      )
      expect(erased.rows).toEqual([{ n: 1 }])
      await client.query('reset role')
      const left = await client.query<{ users: number }>(
        'select count(*)::int as users from restro.auth_user where id = $1',
        [orphan],
      )
      expect(left.rows).toEqual([{ users: 0 }])
    } finally {
      await client.query('rollback')
      client.release()
    }
    // Rolled back: the function is the owner's again, and the orphan still there.
    expect((await authRows(orphan)).user).toBe(1)
  })
})
