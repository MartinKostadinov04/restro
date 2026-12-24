// The "Guest features" action against a real Postgres, as the restro_app role (brief SH-05b): what
// saveGuestFeaturesAction writes, who may call it, and what it drops. The session is the only fake:
// it says who is asking and in which organisation. Each role is a real member, since what somebody
// may do is read from the database.
import { newId } from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import { roleRows } from '@restro/core/service/role-rows-testing'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '@/server/db'
import { venueScreenPaths } from '@/server/revalidate-venue'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'

import { saveGuestFeaturesAction } from './guest-features-actions'

const asked = vi.hoisted(() => ({ tenantId: '', role: 'owner', people: new Map<string, string>() }))
const revalidated = vi.hoisted(() => [] as string[])

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    user: { id: asked.people.get(asked.role), name: 'Tester', email: 'tester@example.test' },
    organizations: [],
    sessionId: 'session-sh05b',
    organization: { id: asked.tenantId, name: 'SH-05b club', slug: 'sh05b-club', role: asked.role },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }))

const ALL_OFF = {
  filters: true,
  call_waiter: { enabled: false, kinds: [] },
  bill: false,
  ordering: false,
  pay: false,
}

describe.skipIf(!hasDatabase)('the Guest features actions (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let owner: pg.Pool
  let venueId: string
  let foreignVenueId: string

  /** The venue's settings as stored, read with the owner connection. */
  const settingsOf = async (id: string): Promise<Record<string, unknown>> =>
    (
      await owner.query<{ settings: Record<string, unknown> }>(
        'select settings from restro.venues where id = $1',
        [id],
      )
    ).rows[0]?.settings ?? {}

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await provisionTenant(pool, { tenantId: tenant, name: 'SH-05b club' })
    await provisionTenant(pool, { tenantId: otherTenant, name: 'Another club' })
    asked.tenantId = tenant
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'SH-05b club',
      testSlug('sh05b'),
    ])
    for (const role of ['owner', 'admin', 'member'] as const) {
      const userId = `sh05b-${newId('us').slice(3)}`
      asked.people.set(role, userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Tester',
        `${userId}@example.test`,
      ])
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${userId}`, tenant, userId],
      )
      if (role !== 'member') await roleRows(owner, tenant).holdEverywhere(userId, role)
    }
    venueId = (await provisionVenue(pool, tenant, { name: 'Main', slug: testSlug('features') })).id
    foreignVenueId = (
      await provisionVenue(pool, otherTenant, { name: 'Else', slug: testSlug('else') })
    ).id
  })

  beforeEach(() => {
    asked.role = 'owner'
    asked.tenantId = tenant
    revalidated.length = 0
  })

  afterAll(async () => {
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of [
        'role_assignments',
        'staff_members',
        'roles',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.query('delete from restro.auth_member where organization_id = $1', [tenant])
      await owner.query('delete from restro.auth_organization where id = $1', [tenant])
      await owner.query('delete from restro.auth_user where id = any($1)', [
        [...asked.people.values()],
      ])
      await owner.end()
    }
  })

  it('saves the switches and the request kinds, in the vocabulary order, and says so to the page', async () => {
    const result = await saveGuestFeaturesAction({
      venueId,
      features: {
        filters: false,
        call_waiter: { enabled: true, kinds: ['bill', 'waiter'] },
        bill: true,
        ordering: false,
        pay: true,
      },
    })
    expect(result).toEqual({ ok: true })
    expect((await settingsOf(venueId)).guest_features).toEqual({
      filters: false,
      call_waiter: { enabled: true, kinds: ['waiter', 'bill'] },
      bill: true,
      ordering: false,
      pay: true,
    })
    expect(revalidated).toEqual(venueScreenPaths(venueId))
  })

  it('lets an admin change them', async () => {
    asked.role = 'admin'
    expect(await saveGuestFeaturesAction({ venueId, features: ALL_OFF })).toEqual({ ok: true })
  })

  it('refuses a plain member and writes nothing', async () => {
    await saveGuestFeaturesAction({ venueId, features: ALL_OFF })
    revalidated.length = 0
    const before = (await settingsOf(venueId)).guest_features
    asked.role = 'member'
    const result = await saveGuestFeaturesAction({
      venueId,
      features: { ...ALL_OFF, bill: true, pay: true },
    })
    expect(result).toEqual({ ok: false, error: 'forbidden' })
    expect((await settingsOf(venueId)).guest_features).toEqual(before)
    expect(revalidated).toEqual([])
  })

  it('refuses input that is not a guest feature set, and a venue of another organisation', async () => {
    const bad = {
      venueId,
      features: { ...ALL_OFF, call_waiter: { enabled: true, kinds: ['drinks'] } },
    }
    expect(await saveGuestFeaturesAction(bad)).toEqual({ ok: false, error: 'invalid' })
    const repeated = {
      venueId,
      features: { ...ALL_OFF, call_waiter: { enabled: true, kinds: ['bill', 'bill'] } },
    }
    expect(await saveGuestFeaturesAction(repeated)).toEqual({ ok: false, error: 'invalid' })

    const elsewhere = await saveGuestFeaturesAction({ venueId: foreignVenueId, features: ALL_OFF })
    expect(elsewhere).toEqual({ ok: false, error: 'invalid' })
    expect((await settingsOf(foreignVenueId)).guest_features).toBeUndefined()
  })
})
