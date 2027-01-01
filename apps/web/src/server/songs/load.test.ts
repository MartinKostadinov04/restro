// The DJ's view against a real Postgres (#1225): whether the reader may change "Take song requests"
// comes from the rights the read itself was made with. `loadDjView` is what the page draws from and
// what the screen's refresh action answers with.
import { newId } from '@restro/core'
import { setModules, setOpenedModules } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import type { Permission } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { holdRoleAtVenue } from '../../../scripts/lib/seed-venue-role'
import { getPool } from '../db'
import { removeOrgs, type SeededOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, testSlug, useTestServerEnvironment } from '../test-database'
import { loadDjView } from './load'

describe.skipIf(!hasDatabase)('the DJ’s view: who may change the switch (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  const tenant = newId('tn')
  const ownerId = `djv-${newId('us').slice(3)}`
  const memberId = `djv-${newId('us').slice(3)}`
  const deviceSession = `device-${ownerId}`
  let venueId: string

  /** The member holds `held` at the venue from here on. */
  const memberHolds = (held: readonly Permission[]) =>
    holdRoleAtVenue(owner, {
      tenantId: tenant,
      venueId,
      userId: memberId,
      displayName: 'Booth',
      roleName: 'Booth',
      permissions: held,
    })

  const read = (userId: string, sessionId = `s-${userId}`) =>
    loadDjView({ tenantId: tenant, venueId, actor: { kind: 'user', userId, sessionId } })

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    app = getPool()
    await prepareTenant(app, { tenantId: tenant, name: 'DJ view club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Main', slug: testSlug('djview') })).id
    await setOpenedModules(app, tenant, { venueId, opened: { song_requests: true } })
    await setModules(app, tenant, { venueId, modules: { song_requests: true } })
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'DJ view club',
      tenant.toLowerCase().replaceAll('_', '-'),
    ])
    for (const [userId, role] of [
      [ownerId, 'owner'],
      [memberId, 'member'],
    ] as const) {
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        role,
        `${userId}@example.test`,
      ])
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${userId}`, tenant, userId],
      )
    }
    const roles = roleRows(owner, tenant)
    await roles.holdEverywhere(ownerId, 'owner')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
       select $1, $2, $3, $4, $5, r.id, r.holder, 'restro', 'system', 'test-seed'
         from restro.roles r where r.id = $6`,
      [
        newId('dv'),
        tenant,
        venueId,
        'Booth tablet',
        deviceSession,
        await roles.organizationRole('shared_tablet'),
      ],
    )
  }, 60_000)

  afterAll(async () => {
    if (owner) {
      await removeOrgs(owner, [
        { tenantId: tenant, ownerId, adminId: ownerId, memberId } as SeededOrg,
      ])
      await owner.end()
    }
  }, 120_000)

  it('says an owner may', async () => {
    expect(await read(ownerId)).toMatchObject({
      ok: true,
      view: { mayChangeSetting: true },
    })
  }, 60_000)

  it('says a DJ may not', async () => {
    await memberHolds(['songs.queue', 'ordering.pause'])
    expect(await read(memberId)).toMatchObject({
      ok: true,
      view: { mayChangeSetting: false },
    })
  }, 60_000)

  it('says a DJ given the song settings may', async () => {
    await memberHolds(['songs.queue', 'settings.songs'])
    expect(await read(memberId)).toMatchObject({
      ok: true,
      view: { mayChangeSetting: true },
    })
  }, 60_000)

  // A shared device holds Staff's rights whoever's account it is (D122 §7), so the owner's tablet
  // is never offered the settings: today it is not given the queue at all.
  it('never says so to an owner’s account on a shared device', async () => {
    const answer = await read(ownerId, deviceSession)
    expect(answer).toEqual({ ok: false, code: 'permission_denied' })
  }, 60_000)
})
