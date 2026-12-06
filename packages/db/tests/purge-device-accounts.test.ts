// Integration tests on a real Postgres for `restro.purge_device_accounts` (migration 0075; #863,
// following D153 / #311; D83): called by restro_purge inside `withTenantPurge`, as the venue purge
// calls it, it erases a binned venue's device rows and the tablet accounts they named (with their
// sessions, sign-in accounts, member rows and, since migration 0077, their push subscriptions in
// this tenant: #873's note, #935), and keeps every account that is not plainly a tablet's of this
// organisation, push subscriptions included. It raises, erasing nothing, for a live venue, another tenant's
// venue, an unknown venue or a call outside the tenant's scope. Only restro_purge may call it. And
// it works with an owner that is held to row-level security, which is what the hosted database's
// owner would be without BYPASSRLS: the tenant's scope is what lets it see the rows.
import { randomUUID } from 'node:crypto'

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
const HEX64 = 'b'.repeat(64)
const DEVICE_EMAIL = (id: string) => `device-${id.slice(-12)}@devices.restro.invalid`

describe.skipIf(!hasDatabase)('restro.purge_device_accounts (migration 0075)', () => {
  const tenantA = testId('tn')
  const tenantB = testId('tn')
  /** Binned: the venue being purged. */
  const binned = testId('vn')
  /** Another binned venue of the same organisation, purged on its own later. */
  const binnedOther = testId('vn')
  /** A live venue of the same organisation. */
  const live = testId('vn')
  /** The other organisation's binned venue. */
  const foreign = testId('vn')
  const users: string[] = []
  let owner: pg.Pool
  let purgePool: DbPool

  const callAs = (tenantId: string, args: readonly [string, string]) =>
    withTenantPurge(purgePool, tenantId, async (tx) => {
      // The call exactly as `eraseVenueDevices` in the worker's purge makes it.
      const { rows } = await tx.execute<{ erased: number }>(
        sql`select restro.purge_device_accounts(${args[0]}, ${args[1]}) as erased`,
      )
      return rows[0]?.erased
    })

  async function user(email: string, orgs: readonly string[], role = 'member'): Promise<string> {
    const id = testId('us')
    users.push(id)
    await owner.query(
      "insert into restro.auth_user (id, name, email) values ($1, 'Restro device', $2)",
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

  async function device(tenantId: string, venueId: string, accountUserId: string | null) {
    const id = testId('dv')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, account_user_id, credential_hash, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, $5, $6, $7, $8, $9)`,
      [
        id,
        tenantId,
        venueId,
        `session-${id}`,
        accountUserId,
        accountUserId === null ? null : HEX64,
        ...SEED,
      ],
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
  /** A Web Push subscription the account made as itself; answers its endpoint hash. */
  async function subscribe(tenantId: string, userId: string): Promise<string> {
    const hash = randomUUID().replaceAll('-', '').repeat(2)
    await owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, 'https://push.example/x', $4, $5, $6, $7, $8)`,
      [tenantId, userId, hash, 'p'.repeat(60), 'a'.repeat(22), ...SEED],
    )
    return hash
  }
  const bin = (venueId: string) =>
    owner.query('update restro.venues set archived_at = now() where id = $1', [venueId])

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
    for (const [tenant, venue] of [
      [tenantA, binned],
      [tenantA, binnedOther],
      [tenantA, live],
      [tenantB, foreign],
    ] as const) {
      await owner.query(
        'insert into restro.venues (id, tenant_id, name, slug, public_id) values ($1, $2, $3, $4, $5)',
        [venue, tenant, 'Venue', testSlug('device-purge'), testPublicId()],
      )
    }
    await bin(binned)
    await bin(binnedOther)
    await bin(foreign)
  })

  afterAll(async () => {
    if (owner) {
      await owner.query('delete from restro.operators where user_id = any($1)', [users])
      await cleanUp(owner, { tenants: [tenantA, tenantB] })
      await owner.query('delete from restro.auth_user where id = any($1)', [users])
      await owner.query('delete from restro.auth_organization where id = any($1)', [
        [tenantA, tenantB],
      ])
      await owner.end()
    }
    await purgePool?.end()
  })

  it("erases the binned venue's devices and its tablets' accounts, keeping every account that is not plainly one", async () => {
    // A tablet of the venue: its account goes, with its session, member and account rows.
    const tablet = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    await device(tenantA, binned, tablet)
    // A browser a staff account marked shared itself: no account of its own.
    await device(tenantA, binned, null)
    // An owner's own account wrongly named by a device row: the row goes, the owner stays.
    const ownerAccount = await user(
      `owner-${testId('x').slice(-8)}@club.example`,
      [tenantA],
      'owner',
    )
    await device(tenantA, binned, ownerAccount)
    // A device email that is also a staff member: kept, and so is its push subscription (#935).
    const staffed = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, 'Staffed', $3, $4, $5, $6)`,
      [testId('sm'), tenantA, staffed, ...SEED],
    )
    const staffedPush = await subscribe(tenantA, staffed)
    await device(tenantA, binned, staffed)
    // A device email that is an operator: kept.
    const operator = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    await owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
      operator,
    ])
    await device(tenantA, binned, operator)
    // A device email that is a member of another organisation too: kept.
    const twoOrgs = await user(DEVICE_EMAIL(testId('x')), [tenantA, tenantB])
    await device(tenantA, binned, twoOrgs)
    // A tablet with a push subscription it made as itself: erased, the subscription first (#935).
    const subscribed = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    const subscribedPush = await subscribe(tenantA, subscribed)
    await device(tenantA, binned, subscribed)
    // Another binned venue's tablet in the same organisation: not this venue's, untouched.
    const otherTablet = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    const otherDevice = await device(tenantA, binnedOther, otherTablet)
    // A tablet of the live venue: untouched.
    const liveTablet = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    const liveDevice = await device(tenantA, live, liveTablet)

    expect(await callAs(tenantA, [tenantA, binned])).toBe(2)

    expect(await count('shared_devices', 'venue_id', binned)).toBe(0)
    expect(await authRows(tablet)).toEqual(GONE)
    expect(await authRows(subscribed)).toEqual(GONE)
    expect(await count('push_subscriptions', 'endpoint_hash', subscribedPush)).toBe(0)
    for (const kept of [ownerAccount, staffed, operator, twoOrgs]) {
      expect((await authRows(kept)).user, kept).toBe(1)
    }
    // A kept account keeps its push subscriptions (#873's note).
    expect(await count('push_subscriptions', 'endpoint_hash', staffedPush)).toBe(1)
    expect(await authRows(twoOrgs)).toEqual({ user: 1, sessions: 1, members: 2, accounts: 1 })
    expect(await authRows(otherTablet)).toEqual({ user: 1, sessions: 1, members: 1, accounts: 1 })
    expect(await count('shared_devices', 'id', otherDevice)).toBe(1)
    expect(await authRows(liveTablet)).toEqual({ user: 1, sessions: 1, members: 1, accounts: 1 })
    expect(await count('shared_devices', 'id', liveDevice)).toBe(1)

    // The other venue's purge takes its own tablet; a second run finds nothing more.
    expect(await callAs(tenantA, [tenantA, binnedOther])).toBe(1)
    expect(await authRows(otherTablet)).toEqual(GONE)
    expect(await callAs(tenantA, [tenantA, binned])).toBe(0)
  })

  it('raises, erasing nothing, for a live venue, an unknown one, or one of another tenant', async () => {
    const liveTablet = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    const liveDevice = await device(tenantA, live, liveTablet)
    const foreignTablet = await user(DEVICE_EMAIL(testId('x')), [tenantB])
    const foreignDevice = await device(tenantB, foreign, foreignTablet)

    expect(await databaseError(callAs(tenantA, [tenantA, live]))).toMatch(/is not in the bin/)
    expect(await databaseError(callAs(tenantA, [tenantA, testId('vn')]))).toMatch(
      /is not in the bin/,
    )
    // Another tenant's binned venue, asked about under this tenant's name.
    expect(await databaseError(callAs(tenantA, [tenantA, foreign]))).toMatch(/is not in the bin/)
    // Or under its own name from this tenant's scope.
    expect(await databaseError(callAs(tenantA, [tenantB, foreign]))).toMatch(
      /not called in the scope of tenant/,
    )

    expect(await count('shared_devices', 'id', liveDevice)).toBe(1)
    expect(await count('shared_devices', 'id', foreignDevice)).toBe(1)
    expect((await authRows(liveTablet)).user).toBe(1)
    expect((await authRows(foreignTablet)).user).toBe(1)
  })

  it('raises outside any tenant scope, even for the purge role', async () => {
    const purge = new pg.Client({ connectionString: purgeDatabaseUrl() })
    await purge.connect()
    try {
      expect(
        await databaseError(
          purge.query('select restro.purge_device_accounts($1, $2)', [tenantA, binned]),
        ),
      ).toMatch(/not called in the scope of tenant/)
    } finally {
      await purge.end()
    }
  })

  it('is denied to the app role and to PUBLIC', async () => {
    const app = new pg.Client({ connectionString: appDatabaseUrl() })
    await app.connect()
    try {
      await app.query('begin')
      await app.query("select set_config('app.tenant_id', $1, true)", [tenantA])
      expect(
        await databaseError(
          app.query('select restro.purge_device_accounts($1, $2)', [tenantA, binned]),
        ),
      ).toMatch(/permission denied for function purge_device_accounts/)
      await app.query('rollback')
    } finally {
      await app.end()
    }
    const { rows } = await owner.query<{ app: boolean; purge: boolean; public: boolean }>(
      `select has_function_privilege('restro_app', p.oid, 'EXECUTE') as app,
              has_function_privilege('restro_purge', p.oid, 'EXECUTE') as purge,
              exists (select 1 from aclexplode(p.proacl) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public
         from pg_proc p where p.oid = 'restro.purge_device_accounts(text, text)'::regprocedure`,
    )
    expect(rows).toEqual([{ app: false, purge: true, public: false }])
  })

  it('works with an owner held to row-level security: the tenant scope is what lets it see', async () => {
    // The local and CI owners bypass row-level security, so this hands the function, for one
    // rolled-back transaction, to a role that does not, with just the privileges its body needs.
    const venue = testId('vn')
    await owner.query(
      'insert into restro.venues (id, tenant_id, name, slug, public_id, archived_at) values ($1, $2, $3, $4, $5, now())',
      [venue, tenantA, 'Venue', testSlug('device-purge'), testPublicId()],
    )
    const tablet = await user(DEVICE_EMAIL(testId('x')), [tenantA])
    await device(tenantA, venue, tablet)
    const role = `restro_rls_owner_${testId('x').slice(-12).toLowerCase()}`
    const client = await owner.connect()
    try {
      await client.query('begin')
      await client.query(`create role ${role} nologin nosuperuser nobypassrls`)
      await client.query(`grant usage on schema restro to ${role}`)
      await client.query(
        `grant select on restro.venues, restro.auth_member, restro.staff_members, restro.operators,
                         restro.auth_invitation to ${role}`,
      )
      await client.query(
        `grant select, delete on restro.shared_devices, restro.push_subscriptions, restro.auth_user
           to ${role}`,
      )
      await client.query(`alter function restro.purge_device_accounts(text, text) owner to ${role}`)
      const held = await client.query<{ bypass: boolean }>(
        `select o.rolsuper or o.rolbypassrls as bypass from pg_proc p
           join pg_roles o on o.oid = p.proowner
          where p.oid = 'restro.purge_device_accounts(text, text)'::regprocedure`,
      )
      expect(held.rows).toEqual([{ bypass: false }])
      // Called as the purge does: restro_purge, in the tenant's scope.
      await client.query('set local role restro_purge')
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantA])
      const erased = await client.query<{ n: number }>(
        'select restro.purge_device_accounts($1, $2) as n',
        [tenantA, venue],
      )
      expect(erased.rows).toEqual([{ n: 1 }])
      await client.query('reset role')
      const left = await client.query<{ devices: number; users: number }>(
        `select (select count(*)::int from restro.shared_devices where venue_id = $1) as devices,
                (select count(*)::int from restro.auth_user where id = $2) as users`,
        [venue, tablet],
      )
      expect(left.rows).toEqual([{ devices: 0, users: 0 }])
    } finally {
      await client.query('rollback')
      client.release()
    }
    // Rolled back: the function is the owner's again, and the tablet still there.
    expect((await authRows(tablet)).user).toBe(1)
  })
})
