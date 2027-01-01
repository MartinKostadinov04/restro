// What an account of Restro's team changes on an organisation that uses barsy, and that the record
// says so (D211, #1226): the systems, a connection, a till venue's price source, the venue made
// from one, its sync settings, a hidden table shown by its tag, and an item's payment mode. These
// are the actions the guard over every action (src/server/security/team-record.test.ts) names as
// made here, because its seeded organisation has no such system. The session, the job queue and pay
// first being possible are the only fakes; everything is written as the restro_app role on a real
// Postgres.

import { generateKeyPairSync } from 'node:crypto'
import { newId } from '@restro/core'
import { upsertBarsyVenues, upsertPlaces } from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createItemAction, createSectionAction } from '@/composer/actions'
import { setItemPaymentModeAction } from '@/composer/payment-mode-actions'
import { getPool } from '@/server/db'
import {
  addInstanceAction,
  saveConnectionAction,
  saveInstanceSettingsAction,
  saveSystemsAction,
  saveVenueSourceAction,
} from '@/server/integration/actions'
import { saveAutomationAction } from '@/server/publish/actions'
import { asked, seen } from '@/server/security/attack-session'
import { setTableTagAction } from '@/server/tables/tag-actions'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'
import { createVenueAction } from '@/server/venues-actions'

vi.mock(
  '@/server/session',
  async () => (await import('@/server/security/attack-session')).sessionModule,
)
vi.mock('next/cache', async () => (await import('@/server/security/attack-session')).cacheModule)
vi.mock('@/server/jobs', async () => {
  const { jobsModule } = await import('@/server/security/attack-session')
  return {
    ...jobsModule,
    enqueueJobIn: (_db: unknown, name: string, data: unknown) => jobsModule.enqueueJob(name, data),
  }
})
vi.mock('@/server/log', async () => (await import('@/server/security/attack-session')).logModule)
vi.mock('@/server/composer/pay-first', () => ({ readItemPayFirstDefault: async () => 'on_bill' }))

const CREDENTIALS = { user: 'api-user-for-tests', password: 'a-test-password-1' }

describe.skipIf(!hasDatabase)('what Restro’s team changes on a barsy organisation', () => {
  const tenant = newId('tn')
  const person = `us_${tenant.slice(3)}`
  const team = `operator:${person}`
  const OK = { ok: true }
  let owner: pg.Pool
  let otherVenue = ''
  // Made in the first test: the connection, and the venue on it.
  let integrationId = ''
  let tillVenue = ''

  /** What the action added to the Log, in every venue of the organisation. */
  async function added(run: () => Promise<unknown>): Promise<{ venue: string; line: string }[]> {
    const read = async () =>
      (
        await owner.query<{ seq: string; venue: string; line: string; actor: string }>(
          `select seq::text, venue_id as venue, concat_ws(':', kind, reason) as line, actor
             from restro.log_entries where tenant_id = $1 order by log_entries.seq`,
          [tenant],
        )
      ).rows
    const before = new Set((await read()).map((row) => row.seq))
    const answer = await run()
    expect(answer, seen.errors.join('; ')).toMatchObject(OK)
    const rows = (await read()).filter((row) => !before.has(row.seq))
    for (const row of rows) expect(row.actor).toBe(team)
    return rows.map(({ venue, line }) => ({ venue, line }))
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url')
    owner = openOwnerPool()
    await prepareTenant(getPool(), { tenantId: tenant, name: 'Team record club' })
    otherVenue = (
      await prepareVenue(getPool(), tenant, { name: 'By hand', slug: testSlug('team') })
    ).id
    await prepareMenu(getPool(), tenant, otherVenue)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      person,
      'Team person',
      `${person}@example.test`,
    ])
    await owner.query('insert into restro.operators (user_id, granted_by) values ($1, $2)', [
      person,
      'test',
    ])
    asked.person = { userId: person, tenantId: tenant, role: 'owner', sessionId: `s-${person}` }
    seen.reset()
  }, 60_000)

  afterAll(async () => {
    asked.person = null
    if (owner) {
      for (const table of [
        'log_entries',
        'events',
        'field_values',
        'placements',
        'menus',
        'nodes',
        'places',
        'tables',
        'areas',
        'job_runs',
        'barsy_venues',
        'integrations',
        'venue_slug_history',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.operators where user_id = $1', [person])
      await owner.query('delete from restro.auth_user where id = $1', [person])
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  })

  it('the systems, a connection and its settings, a venue made from it and what it reads', async () => {
    const system = [{ venue: otherVenue, line: 'restro.changed:system' }]
    expect(
      await added(() => saveSystemsAction({ organizationId: tenant, systems: ['barsy'] })),
    ).toEqual(system)

    const host = `${testSlug('team')}.barsyonline.com`
    expect(
      await added(async () => {
        const made = await addInstanceAction({
          organizationId: tenant,
          kind: 'barsy',
          host,
          ...CREDENTIALS,
        })
        if (made.ok) integrationId = made.integrationId ?? ''
        return made
      }),
    ).toEqual(system)
    expect(
      await added(() => saveConnectionAction({ integrationId, host, ...CREDENTIALS })),
    ).toEqual(system)
    expect(
      await added(() =>
        saveInstanceSettingsAction({
          integrationId,
          settings: { allergenKey: null, defaultLocale: 'bg_BG' },
        }),
      ),
    ).toEqual(system)

    // What the worker's connection check leaves: the instance connected, its venue read.
    await owner.query("update restro.integrations set status = 'connected' where id = $1", [
      integrationId,
    ])
    await upsertBarsyVenues(getPool(), seedAuthority(tenant), integrationId, [
      { bid: 5, name: 'Till bar' },
    ])
    const lines = await added(async () => {
      const made = await createVenueAction({
        organizationId: tenant,
        source: { kind: 'instance', integrationId, bid: 5 },
      })
      if (made.ok) tillVenue = made.venueId
      return made
    })
    // The new venue's own Log only.
    expect(lines).toEqual([{ venue: tillVenue, line: 'restro.venue_created' }])
    const venueId = tillVenue

    expect(
      await added(() =>
        saveVenueSourceAction({ venueId, settings: { priceSource: 'current_price' } }),
      ),
    ).toEqual([{ venue: venueId, line: 'restro.changed:system' }])
    expect(
      await added(() =>
        saveAutomationAction({
          venueId,
          sync: { mode: 'manual', incremental_minutes: 5, full_pull_time: '05:00' },
          afterSync: 'manual',
        }),
      ),
    ).toEqual([
      { venue: venueId, line: 'restro.changed:sync' },
      { venue: venueId, line: 'restro.changed:publish' },
    ])
  })

  it('tagging a hidden table Guest: the tag, and that the table is shown again', async () => {
    await upsertPlaces(
      getPool(),
      seedAuthority(tenant),
      integrationId,
      5,
      [{ placeId: '1', placeNum: '1', salonName: 'Main hall', isPublic: false }],
      { pagesOk: [true] },
    )
    const table = async () =>
      (
        await owner.query<{ id: string; tag: string; hidden: boolean }>(
          'select id, tag, hidden from restro.tables where venue_id = $1',
          [tillVenue],
        )
      ).rows[0]
    const before = await table()
    expect(before).toMatchObject({ tag: 'not_assigned', hidden: true })
    const lines = await added(() =>
      setTableTagAction({ venueId: tillVenue, tableId: before?.id, tag: 'guest' }),
    )
    expect(await table()).toMatchObject({ tag: 'guest', hidden: false })
    expect(lines).toEqual([
      { venue: tillVenue, line: 'settings.changed:table_tag' },
      { venue: tillVenue, line: 'restro.changed:tables' },
    ])
  })

  it('an item’s payment mode, in the menu’s own rows', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'select id from restro.menus where venue_id = $1',
      [otherVenue],
    )
    const menu = { venueId: otherVenue, menuId: rows[0]?.id }
    const [sectionId, itemId] = [newId('nd'), newId('nd')]
    const title = { bg_BG: 'Напитки' }
    expect(
      await createSectionAction({ ...menu, id: sectionId, parentId: null, title, sortKey: 'a0' }),
    ).toEqual(OK)
    expect(
      await createItemAction({ ...menu, id: itemId, sectionId, name: title, sortKey: 'a0' }),
    ).toEqual(OK)
    expect(
      await added(() =>
        setItemPaymentModeAction({ venueId: otherVenue, itemIds: [itemId], mode: 'pay_first' }),
      ),
    ).toEqual([])
    const values = await owner.query<{ key: string; actor: string }>(
      'select field_key as key, actor from restro.field_values where node_id = $1',
      [itemId],
    )
    expect(values.rows.map((row) => row.key)).toContain('payment_mode')
    expect(new Set(values.rows.map((row) => row.actor))).toEqual(new Set([team]))
  })
})
