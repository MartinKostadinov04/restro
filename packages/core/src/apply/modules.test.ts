// A venue's modules (D155, #461): the reader `readModules` and the writer `setModules` with its
// three refusals. The engine's `module_off` is `service/modules.test.ts`'s. Postgres as
// restro_app; skipped without a database.
import { createPool, type DbPool, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { ChangeSet } from '../change-set'
import { newId } from '../ids'
import {
  MODULES_BEFORE_THE_SWITCH,
  NEW_VENUE_MODULES,
  readModules,
  type VenueModules,
} from '../modules'
import { DEFAULT_GUEST_FEATURES, type GuestFeatures } from '../theme'
import { apply } from './apply'
import { setGuestFeatures } from './guest-features'
import { ModulesError, readModulesView, setModules } from './modules'
import { type ProvisionedMenu, provisionMenu, provisionTenant, provisionVenue } from './provision'
import { publishMenu } from './publish'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

const ALL_ON: VenueModules = { ordering: true, reservations: true, song_requests: false }

describe('readModules (no database needed)', () => {
  it('reads a venue from before the switch as it was: ordering and reservations on', () => {
    expect(readModules({})).toEqual(MODULES_BEFORE_THE_SWITCH)
    expect(readModules(null)).toEqual(MODULES_BEFORE_THE_SWITCH)
    expect(MODULES_BEFORE_THE_SWITCH).toEqual(ALL_ON)
  })

  it('reads what is stored, and an unreadable value as before the switch', () => {
    const stored = { ordering: false, reservations: true, song_requests: false }
    expect(readModules({ other: 1, modules: stored })).toEqual(stored)
    expect(readModules({ modules: { ordering: 'yes' } })).toEqual(MODULES_BEFORE_THE_SWITCH)
  })

  it('starts a new venue with the menu only', () => {
    expect(NEW_VENUE_MODULES).toEqual({
      ordering: false,
      reservations: false,
      song_requests: false,
    })
  })

  it('refuses malformed input before reaching the database', async () => {
    for (const input of [
      { venueId: 'vn_nope', modules: ALL_ON },
      { venueId: newId('vn'), modules: { ordering: 'yes' } },
      { venueId: newId('vn'), modules: ALL_ON, extra: 1 },
    ]) {
      await expect(setModules({} as DbPool, newId('tn'), input as never)).rejects.toMatchObject({
        name: 'ModulesError',
        code: 'invalid_input',
      })
    }
  })
})

describe.skipIf(!hasDatabase)('setModules against Postgres', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let venueId: `vn_${string}`
  let menu: ProvisionedMenu
  let minutes = 0

  const OFFERING: GuestFeatures = { ...DEFAULT_GUEST_FEATURES, bill: true }

  const settingsOf = async () =>
    (
      await withTenant(app, tenant, (tx) => tx.select().from(venues).where(eq(venues.id, venueId)))
    )[0]?.settings
  const save = (modules: VenueModules, now?: Date) =>
    setModules(app, tenant, { venueId, modules, ...(now === undefined ? {} : { now }) })
  const publish = async () => {
    minutes += 10
    const result = await publishMenu(
      app,
      tenant,
      { menuId: menu.id, venueId, reason: 'manual', actor: 'user:us_test' },
      { now: new Date(Date.parse('2026-11-01T18:00:00Z') + minutes * 60_000) },
    )
    expect(result.status).toBe('published')
  }
  const booking = async (serviceDate: string, kind = 'booking', status = 'reserved') => {
    const id = newId('rv')
    await owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, $4, ($4::date + time '20:00') at time zone 'UTC', $5, $6,
               case when $5 = 'block' then null else 4 end,
               case when $5 = 'block' then null else 'Party' end, 'staff', 'system', 'test-seed')`,
      [id, tenant, venueId, serviceDate, kind, status],
    )
    return id
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-modules-tests' })
    await provisionTenant(app, { tenantId: tenant, name: 'Modules test club' })
    await provisionTenant(app, { tenantId: otherTenant, name: 'Another club' })
    venueId = (await provisionVenue(app, tenant, { name: 'Main', slug: testSlug('modules') }))
      .id as `vn_${string}`
    menu = await provisionMenu(app, tenant, venueId)
    const section = newId('nd')
    const item = newId('nd')
    const manual = (node: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id: node },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    const result = await apply(app, tenant, {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'user:us_test',
      observedAt: new Date().toISOString(),
      ops: [
        {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent: { id: menu.id },
          status: 'active',
          sortKey: 'end',
        },
        manual(section, 'title', { bg_BG: 'Бар', en_US: 'Bar' }),
        { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
        manual(item, 'name', { bg_BG: 'Вода', en_US: 'Water' }),
        manual(item, 'price', { amount_minor: 300, currency: 'EUR' }),
        manual(item, 'allergens', []),
        { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
      ],
    } as ChangeSet)
    expect(result.rejected).toEqual([])
  })
  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant, otherTenant])
    await owner?.end()
    await app?.end()
  })

  it('reads a venue with no key as before the switch, and a provisioned one with the key it was given', async () => {
    expect(readModules(await settingsOf())).toEqual(ALL_ON)
    const fresh = await provisionVenue(app, tenant, {
      name: 'Fresh',
      slug: testSlug('modules-fresh'),
      modules: NEW_VENUE_MODULES,
    })
    expect(await readModulesView(app, tenant, fresh.id)).toEqual({
      modules: NEW_VENUE_MODULES,
      takesOrders: false,
    })
    expect(await readModulesView(app, otherTenant, fresh.id)).toBeNull()
  })

  it('refuses ordering off while the guest features or the live menu offer a service of it', async () => {
    await setGuestFeatures(app, tenant, { venueId, features: OFFERING })
    await publish()
    const off = { ...ALL_ON, ordering: false }
    await expect(save(off)).rejects.toMatchObject({ code: 'guest_features_on' })

    // The switches are off, but the menu guests see still offers the bill: publish first.
    await setGuestFeatures(app, tenant, { venueId, features: DEFAULT_GUEST_FEATURES })
    await expect(save(off)).rejects.toMatchObject({ code: 'guest_features_on' })
    expect(readModules(await settingsOf())).toEqual(ALL_ON)

    await publish()
    expect(await save(off)).toEqual(off)
    expect(await settingsOf()).toMatchObject({
      guest_features: DEFAULT_GUEST_FEATURES,
      modules: off,
    })
  })

  it('refuses a service of ordering in the guest features while Ordering is off', async () => {
    await expect(
      setGuestFeatures(app, tenant, { venueId, features: OFFERING }),
    ).rejects.toMatchObject({ name: 'GuestFeaturesError', code: 'ordering_off' })
    // The menu's filters are not ordering's.
    await setGuestFeatures(app, tenant, {
      venueId,
      features: { ...DEFAULT_GUEST_FEATURES, filters: false },
    })
  })

  it('refuses ordering on where the source cannot take orders onto a bill, and allows it with a till', async () => {
    const off = { ...ALL_ON, ordering: false }
    await expect(save(ALL_ON)).rejects.toMatchObject({ code: 'no_bill' })
    expect(await readModulesView(app, tenant, venueId)).toMatchObject({ takesOrders: false })

    const integration = newId('in')
    await owner.query(
      "insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', 'modules.example.test')",
      [integration, tenant],
    )
    await owner.query(
      'insert into restro.barsy_venues (tenant_id, integration_id, bid, name, venue_id) values ($1, $2, 1, $3, $4)',
      [tenant, integration, 'Till', venueId],
    )
    expect(await readModulesView(app, tenant, venueId)).toMatchObject({ takesOrders: true })

    // A removed instance takes no orders (D81).
    await owner.query('update restro.integrations set removed_at = now() where id = $1', [
      integration,
    ])
    await expect(save(ALL_ON)).rejects.toMatchObject({ code: 'no_bill' })
    await owner.query('update restro.integrations set removed_at = null where id = $1', [
      integration,
    ])

    expect(await save(ALL_ON)).toEqual(ALL_ON)
    // Saving what is stored refuses nothing (only a module that changes is checked).
    expect(await save(ALL_ON)).toEqual(ALL_ON)
    // Ordering already on stays switchable off, whatever the source.
    expect(await save(off)).toEqual(off)
    expect(await save(ALL_ON)).toEqual(ALL_ON)
  })

  it('refuses reservations off while bookings are to come, tonight included', async () => {
    const now = new Date('2026-11-10T20:00:00Z')
    const off = { ...ALL_ON, reservations: false }
    const tonight = await booking('2026-11-10')
    await expect(save(off, now)).rejects.toMatchObject({ code: 'bookings_to_come' })
    await owner.query("update restro.reservations set status = 'cancelled' where id = $1", [
      tonight,
    ])
    const later = await booking('2026-11-14', 'walk_in', 'requested')
    await expect(save(off, now)).rejects.toMatchObject({ code: 'bookings_to_come' })
    await owner.query('update restro.reservations set deleted_at = now() where id = $1', [later])

    // A past night's party and a block of a spot are not guests to come.
    await booking('2026-11-08')
    await booking('2026-11-15', 'block')
    expect(await save(off, now)).toEqual(off)
    expect(readModules(await settingsOf())).toEqual(off)
  })

  it('refuses reservations off while the booking page takes requests', async () => {
    expect(await save(ALL_ON)).toEqual(ALL_ON)
    await owner.query(
      `insert into restro.reservation_settings
         (tenant_id, venue_id, turn_minutes, online, source, actor, job_id)
       values ($1, $2, 120, '{"bookingPage": true}', 'staff', 'system', 'test-seed')`,
      [tenant, venueId],
    )
    const off = { ...ALL_ON, reservations: false }
    await expect(save(off)).rejects.toMatchObject({ code: 'booking_page_on' })
    expect(readModules(await settingsOf())).toEqual(ALL_ON)
    await owner.query(
      `update restro.reservation_settings set online = online || '{"bookingPage": false}'
        where venue_id = $1`,
      [venueId],
    )
    expect(await save(off)).toEqual(off)
  })

  it('sets only the modules named; the rest keep their stored value', async () => {
    expect(await save(ALL_ON)).toEqual(ALL_ON)
    expect(await setModules(app, tenant, { venueId, modules: { reservations: false } })).toEqual({
      ...ALL_ON,
      reservations: false,
    })
    expect(await setModules(app, tenant, { venueId, modules: { song_requests: true } })).toEqual({
      ...ALL_ON,
      reservations: false,
      song_requests: true,
    })
    expect(await save(ALL_ON)).toEqual(ALL_ON)
  })

  it("refuses an unknown venue and never writes another tenant's venue", async () => {
    await expect(
      setModules(app, tenant, { venueId: newId('vn'), modules: ALL_ON }),
    ).rejects.toMatchObject({ code: 'venue_not_found' })
    await expect(setModules(app, otherTenant, { venueId, modules: ALL_ON })).rejects.toBeInstanceOf(
      ModulesError,
    )
  })
})
