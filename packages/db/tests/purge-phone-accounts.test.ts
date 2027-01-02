// Integration tests on a real Postgres for `restro.purge_phone_accounts` (migration 0106; D212,
// #1280, D83): called by restro_purge inside `withTenantPurge`, as the worker's purge calls it after
// it has erased people who left long ago. It erases the accounts only their own phones signed in to,
// with their passkeys, sessions, member rows and alert devices, and keeps every account anything
// still names. It raises outside the tenant's scope, only restro_purge may call it, and it works
// with an owner held to row-level security, as the routines of 0075 and 0077 do.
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
const PHONE_EMAIL = () => `${testId('x').slice(-12)}@people.restro.invalid`.toLowerCase()

describe.skipIf(!hasDatabase)('restro.purge_phone_accounts (migration 0106)', () => {
  const tenantA = testId('tn')
  const tenantB = testId('tn')
  const venueA = testId('vn')
  const users: string[] = []
  let owner: pg.Pool
  let purgePool: DbPool

  const callAs = (tenantId: string, arg: string) =>
    withTenantPurge(purgePool, tenantId, async (tx) => {
      // The call exactly as the service step of the worker's purge makes it.
      const { rows } = await tx.execute<{ erased: number }>(
        sql`select restro.purge_phone_accounts(${arg}) as erased`,
      )
      return rows[0]?.erased
    })

  async function user(email: string, orgs: readonly string[], role = 'member'): Promise<string> {
    const id = testId('us')
    users.push(id)
    await owner.query(
      `insert into restro.auth_user (id, name, email) values ($1, 'Somebody', $2)`,
      [id, email],
    )
    for (const org of orgs) {
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [testId('mb'), org, id, role],
      )
    }
    const key = testId('pk')
    await owner.query(
      `insert into restro.auth_passkey (id, user_id, credential_id, public_key, rp_id, copyable, copied)
       values ($1, $2, $1, 'a-key', 'localhost', false, false)`,
      [key, id],
    )
    await owner.query(
      `insert into restro.auth_session (id, expires_at, token, user_id, made_by, passkey_id)
       values ($1, now() + interval '30 days', $2, $3, 'passkey', $4)`,
      [testId('se'), testId('tk'), id, key],
    )
    return id
  }
  const subscribe = (userId: string, tenantId: string, letter: string) =>
    owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        tenantId,
        userId,
        letter.repeat(64),
        `https://push.example/${letter}`,
        'p'.repeat(60),
        'a'.repeat(22),
        ...SEED,
      ],
    )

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
    passkeys: await count('auth_passkey', 'user_id', id),
  })
  const GONE = { user: 0, sessions: 0, members: 0, passkeys: 0 }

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

  it("erases this organisation's accounts that nobody has any more, and keeps every other", async () => {
    const gone = await user(PHONE_EMAIL(), [tenantA])
    await subscribe(gone, tenantA, 'a')
    // One a person is still linked to, whether they left or not.
    const linked = await user(PHONE_EMAIL(), [tenantA])
    const person = async (userId: string | null) => {
      const id = testId('sm')
      await owner.query(
        `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
         values ($1, $2, 'Somebody', $3, $4, $5, $6)`,
        [id, tenantA, userId, ...SEED],
      )
      return id
    }
    await person(linked)
    // One whose ended phone is still on record with its person, who is no longer linked to it.
    const phoned = await user(PHONE_EMAIL(), [tenantA])
    await owner.query(
      `insert into restro.person_phones
         (id, tenant_id, staff_member_id, passkey_id, given_by, revoked_at, source, actor, job_id)
       select $1, $2, $3, k.id, 'operator:us_team', now(), $5, $6, $7
         from restro.auth_passkey k where k.user_id = $4`,
      [testId('pn'), tenantA, await person(null), phoned, ...SEED],
    )
    const twoOrgs = await user(PHONE_EMAIL(), [tenantA, tenantB])
    const tablet = await user(PHONE_EMAIL(), [tenantA])
    const device = testId('dv')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, account_user_id, credential_hash, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, $5, $6, $7, $8, $9)`,
      [device, tenantA, venueA, `session-${device}`, tablet, HEX64, ...SEED],
    )
    const operator = await user(PHONE_EMAIL(), [tenantA])
    await owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
      operator,
    ])
    const alerted = await user(PHONE_EMAIL(), [tenantA])
    await subscribe(alerted, tenantB, 'b')
    const inviter = await user(PHONE_EMAIL(), [tenantA])
    await owner.query(
      `insert into restro.auth_invitation (id, organization_id, email, role, expires_at, inviter_id)
       values ($1, $2, 'guest@club.example', 'member', now() + interval '2 days', $3)`,
      [testId('iv'), tenantA, inviter],
    )
    // Accounts with an email, a lookalike among them, and another organisation's own.
    const withEmail = await user(`${testId('x').slice(-8)}@club.example`, [tenantA])
    const lookalike = await user(`${testId('x').slice(-8)}@notpeople.restro.invalid`, [tenantA])
    const foreign = await user(PHONE_EMAIL(), [tenantB])

    expect(await callAs(tenantA, tenantA)).toBe(1)

    expect(await authRows(gone)).toEqual(GONE)
    expect(await count('push_subscriptions', 'user_id', gone)).toBe(0)
    for (const kept of [linked, phoned, tablet, operator, alerted, inviter, withEmail, lookalike]) {
      expect(await authRows(kept), kept).toEqual({ user: 1, sessions: 1, members: 1, passkeys: 1 })
    }
    expect((await authRows(twoOrgs)).members).toBe(2)
    expect((await authRows(foreign)).user).toBe(1)

    expect(await callAs(tenantA, tenantA)).toBe(0)
    expect(await callAs(tenantB, tenantB)).toBe(1)
    expect(await authRows(foreign)).toEqual(GONE)
    expect((await authRows(twoOrgs)).user).toBe(1)
    // For the tests after this one: an owner held to row-level security can't see it.
    await owner.query('delete from restro.push_subscriptions where tenant_id = $1', [tenantB])
    await owner.query('delete from restro.auth_user where id = $1', [alerted])
  })

  it('raises outside the tenant scope, even for the purge role, erasing nothing', async () => {
    const orphan = await user(PHONE_EMAIL(), [tenantA])
    // Another tenant's id from this tenant's scope.
    expect(await databaseError(callAs(tenantB, tenantA))).toMatch(
      /not called in the scope of tenant/,
    )
    const purge = new pg.Client({ connectionString: purgeDatabaseUrl() })
    await purge.connect()
    try {
      expect(
        await databaseError(purge.query('select restro.purge_phone_accounts($1)', [tenantA])),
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
        await databaseError(app.query('select restro.purge_phone_accounts($1)', [tenantA])),
      ).toMatch(/permission denied for function purge_phone_accounts/)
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
         from pg_proc p where p.oid = 'restro.purge_phone_accounts(text)'::regprocedure`,
    )
    expect(rows).toEqual([{ app: false, purge: true, backup: false, public: false }])
  })

  it('works with an owner held to row-level security: the tenant scope is what lets it see', async () => {
    // The local and CI owners bypass row-level security, so this hands the function, for one
    // rolled-back transaction, to a role that does not, with just the privileges its body needs.
    const orphan = await user(PHONE_EMAIL(), [tenantA])
    const role = `restro_rls_owner_${testId('x').slice(-12).toLowerCase()}`
    const client = await owner.connect()
    try {
      await client.query('begin')
      await client.query(`create role ${role} nologin nosuperuser nobypassrls`)
      await client.query(`grant usage on schema restro to ${role}`)
      await client.query(
        `grant select on restro.auth_member, restro.shared_devices, restro.staff_members,
                         restro.person_phones, restro.auth_passkey, restro.operators,
                         restro.auth_invitation
           to ${role}`,
      )
      await client.query(
        `grant select, delete on restro.auth_user, restro.push_subscriptions to ${role}`,
      )
      await client.query(`alter function restro.purge_phone_accounts(text) owner to ${role}`)
      const held = await client.query<{ bypass: boolean }>(
        `select o.rolsuper or o.rolbypassrls as bypass from pg_proc p
           join pg_roles o on o.oid = p.proowner
          where p.oid = 'restro.purge_phone_accounts(text)'::regprocedure`,
      )
      expect(held.rows).toEqual([{ bypass: false }])
      // Called as the tick does: restro_purge, in the tenant's scope.
      await client.query('set local role restro_purge')
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantA])
      const erased = await client.query<{ n: number }>(
        'select restro.purge_phone_accounts($1) as n',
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
