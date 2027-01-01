// A POS zone with no table left is archived (D198; #1015), on a real Postgres as the restro_app
// role: with its last table (the owner's Remove now, the automatic archive, the POS deleting the
// place), at the next complete floor read for a zone already empty, never for a zone whose tables
// are only hidden, never from a read that concluded nothing (rule 6), never on a hand-made venue;
// and a hall listed again brings its zone back as the manager left it, never as a second row.
// Skipped without a database.

import { randomUUID } from 'node:crypto'
import { areas, createPool, type DbPool, venueTables, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'
import { mapBarsyVenue, upsertBarsyVenues, upsertPlaces } from '../apply/barsy-venues'
import { applyFloor } from '../apply/floor'
import { createIntegration } from '../apply/sources'
import {
  createArea,
  listVenueAreas,
  renameArea,
  setAreaHidden,
  setTableHidden,
} from '../apply/tables'
import {
  appDatabaseUrl,
  cleanUp,
  hasDatabase,
  openOwnerPool,
  testSlug,
} from '../apply/test-database'
import { archiveEmptyZonesIn } from '../apply/till-tables'
import { type Floor, posRef, type Reading } from '../connectors/service'
import { newId } from '../ids'
import { prepareTenant, prepareVenue } from '../testing/prepare-venue'
import type { ServiceContext } from './context'
import { applyOrganization, applyService, type ServiceCommand } from './index'

/** One POS table: its POS id, its number and its hall. */
type T = readonly [pos: string, name: string, hall: string]

const floorOf = (tables: readonly T[]): Floor => ({
  tables: tables.map(([pos, name, hall]) => ({
    ref: posRef(pos),
    name,
    area: hall,
    bar: null,
    paymentTable: null,
  })),
  bars: [],
})
const complete = (tables: readonly T[]): Reading<Floor> => ({
  complete: true,
  value: floorOf(tables),
})

const TERRACE: readonly T[] = [
  ['t1', '1', 'Terrace'],
  ['t2', '2', 'Terrace'],
]
const HALL: readonly T[] = [
  ['h1', '10', 'Hall'],
  ['h2', '11', 'Hall'],
]
const BOTH = [...TERRACE, ...HALL]

describe.skipIf(!hasDatabase)(
  'a POS zone with no table left (D198, as the restro_app role)',
  () => {
    const tenant = newId('tn')
    const ownerId = `us-zones-${newId('jb').slice(3)}`
    let app: DbPool
    let owner: pg.Pool
    let nextBid = 1
    let nextHost = 1

    beforeAll(async () => {
      owner = openOwnerPool()
      app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-empty-zones-tests' })
      await prepareTenant(app, { tenantId: tenant, name: 'Zones club' })
      // Remove now is the owner's (the tenant is the Better Auth organisation).
      await owner.query(
        'insert into restro.auth_organization (id, name, slug) values ($1, $2, $1)',
        [tenant, 'Zones club'],
      )
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        ownerId,
        'Zones owner',
        `${ownerId}@example.test`,
      ])
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${ownerId}`, tenant, ownerId, 'member'],
      )
      const made = await applyOrganization(
        app,
        { type: 'owner.first', userId: ownerId, displayName: 'Zones owner' },
        { tenantId: tenant, origin: 'worker', actor: { kind: 'system' }, jobId: 'test-seed' },
      )
      if (made.status !== 'accepted') throw new Error(JSON.stringify(made))
    })

    afterAll(async () => {
      await app?.end()
      if (owner) {
        await cleanUp(owner, [tenant])
        await owner.query('delete from restro.auth_member where organization_id = $1', [tenant])
        await owner.query('delete from restro.auth_organization where id = $1', [tenant])
        await owner.query('delete from restro.auth_user where id = $1', [ownerId])
        await owner.end()
      }
    })

    /** A venue served by a till venue of a POS instance of its own. */
    async function posVenue() {
      const integrationId = (
        await createIntegration(app, seedAuthority(tenant), {
          kind: 'sim',
          host: `zones-${nextHost++}.test`,
        })
      ).id
      const venue = await prepareVenue(app, tenant, { name: 'Zones', slug: testSlug('zones') })
      const bid = nextBid++
      await upsertBarsyVenues(app, seedAuthority(tenant), integrationId, [{ bid, name: 'Zones' }])
      expect(
        (await mapBarsyVenue(app, seedAuthority(tenant), integrationId, bid, venue.id)).ok,
      ).toBe(true)
      return { venueId: venue.id, bid, integrationId }
    }
    type At = Awaited<ReturnType<typeof posVenue>>

    const read = async (at: At, reading: Reading<Floor>, now?: Date) =>
      applyFloor(app, seedAuthority(tenant, 'floor'), {
        integrationId: at.integrationId,
        bid: at.bid,
        jobId: newId('jb'),
        reading,
        ...(now === undefined ? {} : { now }),
      })

    /** Every area row of the venue, archived ones too. */
    const zonesOf = (venueId: string) =>
      withTenant(app, tenant, (tx) => tx.select().from(areas).where(eq(areas.venueId, venueId)))
    const zoneNamed = async (venueId: string, name: string) => {
      const found = (await zonesOf(venueId)).filter((zone) => zone.name === name)
      if (found.length !== 1) throw new Error(`${found.length} zones named ${name}`)
      return found[0] as NonNullable<(typeof found)[number]>
    }
    /** The live tables of a zone, by id. */
    const tablesIn = async (zoneId: string) =>
      (
        await withTenant(app, tenant, (tx) =>
          tx.select().from(venueTables).where(eq(venueTables.areaId, zoneId)),
        )
      ).filter((table) => table.archivedAt === null)
    const shown = async (venueId: string) =>
      (await listVenueAreas(app, seedCan('tables.see', tenant, venueId)))
        .map((zone) => zone.name)
        .sort()

    const removeNow = async (at: At, tableIds: readonly string[]) => {
      const context: ServiceContext = {
        tenantId: tenant,
        venueId: at.venueId,
        origin: 'staff',
        actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
        jobId: `req-${randomUUID()}`,
        signedInAt: new Date(),
      }
      const { result } = await applyService(
        app,
        { type: 'tables.remove_gone', tableIds } as ServiceCommand,
        context,
      )
      if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
      return result.details
    }
    const archiveDue = async (at: At, tableIds: readonly string[]) => {
      const context: ServiceContext = {
        tenantId: tenant,
        venueId: at.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `jb-${randomUUID()}`,
      }
      const { result } = await applyService(
        app,
        { type: 'floor.archive_gone', tableIds } as ServiceCommand,
        context,
      )
      if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
      return result.details
    }
    /** A POS venue whose Terrace a complete read no longer lists: its two tables are gone. */
    async function terraceGone() {
      const at = await posVenue()
      await read(at, complete(BOTH))
      const terrace = await zoneNamed(at.venueId, 'Terrace')
      const goneTables = (await tablesIn(terrace.id)).map((table) => table.id)
      expect(goneTables).toHaveLength(2)
      await read(at, complete(HALL))
      return { at, terrace, goneTables }
    }

    it('keeps a zone whose tables are only gone, and archives it with them on Remove now', async () => {
      const { at, terrace, goneTables } = await terraceGone()
      // Gone tables are still live (D195): the zone stays until they go.
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()

      expect(await removeNow(at, goneTables)).toEqual({ archived: 2, left: 0, zonesArchived: 1 })
      const after = await zoneNamed(at.venueId, 'Terrace')
      expect(after.id).toBe(terrace.id)
      expect(after.archivedAt).not.toBeNull()
      // Nothing is deleted (D83), and the Table manager no longer shows it.
      expect((await zonesOf(at.venueId)).map((zone) => zone.name).sort()).toEqual([
        'Hall',
        'Terrace',
      ])
      expect(await shown(at.venueId)).toEqual(['Hall'])
    })

    it('leaves the zone while one of its gone tables is left out of Remove now', async () => {
      const { at, goneTables } = await terraceGone()
      expect(await removeNow(at, goneTables.slice(0, 1))).toEqual({ archived: 1, left: 0 })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()
    })

    it('archives the zone with its last table on the automatic archive', async () => {
      const { at, goneTables } = await terraceGone()
      expect(await archiveDue(at, goneTables)).toEqual({ archived: 2, left: 0, zonesArchived: 1 })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).not.toBeNull()
      expect(await shown(at.venueId)).toEqual(['Hall'])
    })

    it('archives a zone that is empty already at the next complete read', async () => {
      const at = await posVenue()
      await read(at, complete(BOTH))
      const terrace = await zoneNamed(at.venueId, 'Terrace')
      // A zone emptied before D198: its tables archived, the zone left behind.
      await owner.query('update restro.tables set archived_at = now() where area_id = $1', [
        terrace.id,
      ])
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()

      // The read that archives it says so: its caller queues the booking file (D198).
      expect(await read(at, complete(HALL))).toMatchObject({ kind: 'applied', zonesChanged: true })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).not.toBeNull()
      expect((await zoneNamed(at.venueId, 'Hall')).archivedAt).toBeNull()
      // A read that changes no zone says so too: nothing is queued for it.
      expect(await read(at, complete(HALL))).toMatchObject({ kind: 'applied', zonesChanged: false })
    })

    it('keeps a zone whose tables are only hidden: hidden tables are live', async () => {
      const at = await posVenue()
      await read(at, complete(BOTH))
      const terrace = await zoneNamed(at.venueId, 'Terrace')
      for (const table of await tablesIn(terrace.id)) {
        expect((await setTableHidden(app, seedAuthority(tenant), table.id, true)).ok).toBe(true)
      }
      expect((await setAreaHidden(app, seedAuthority(tenant), terrace.id, true)).ok).toBe(true)
      expect(await read(at, complete(BOTH))).toMatchObject({ zonesChanged: false })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()
      expect(await shown(at.venueId)).toEqual(['Hall', 'Terrace'])
    })

    it('concludes nothing from a read that is not complete, or that lists no table (rule 6)', async () => {
      const at = await posVenue()
      await read(at, complete(BOTH))
      const terrace = await zoneNamed(at.venueId, 'Terrace')
      await owner.query('update restro.tables set archived_at = now() where area_id = $1', [
        terrace.id,
      ])
      expect(await read(at, { complete: false, reason: 'a page failed' })).toMatchObject({
        kind: 'incomplete',
      })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()
      expect(await read(at, complete([]))).toMatchObject({ kind: 'applied', zonesChanged: false })
      expect((await zoneNamed(at.venueId, 'Terrace')).archivedAt).toBeNull()
    })

    it('brings the zone back as the manager left it when its hall is listed again, never as a second row', async () => {
      const { at, terrace, goneTables } = await terraceGone()
      expect((await renameAreaOf(terrace.id, 'Roof terrace')).ok).toBe(true)
      expect((await setAreaHidden(app, seedAuthority(tenant), terrace.id, true)).ok).toBe(true)
      await removeNow(at, goneTables)
      const archived = await zoneNamed(at.venueId, 'Roof terrace')
      expect(archived.archivedAt).not.toBeNull()

      // A read that lists only the gone hall's name on no listed place brings nothing back.
      expect(await read(at, complete(HALL))).toMatchObject({ zonesChanged: false })
      expect((await zoneNamed(at.venueId, 'Roof terrace')).archivedAt).not.toBeNull()

      // The hall is listed again: the same row comes back, with its name, order and hidden.
      const result = await read(at, complete(BOTH))
      expect(result).toMatchObject({ kind: 'applied', zonesChanged: true })
      const back = await zoneNamed(at.venueId, 'Roof terrace')
      expect(back).toMatchObject({
        id: terrace.id,
        archivedAt: null,
        hidden: true,
        sortKey: terrace.sortKey,
        sourceKey: terrace.sourceKey,
      })
      expect(await zonesOf(at.venueId)).toHaveLength(2)
      // Its tables come back in it, as a gone table does (D195 §3).
      expect((await tablesIn(terrace.id)).map((table) => table.id).sort()).toEqual(
        [...goneTables].sort(),
      )
      expect(await shown(at.venueId)).toEqual(['Hall', 'Roof terrace'])
    })

    it('archives the zone with its last table when the POS deletes the place', async () => {
      const integrationId = (
        await createIntegration(app, seedAuthority(tenant), {
          kind: 'barsy',
          host: `zones-${nextHost++}.test`,
        })
      ).id
      const venue = await prepareVenue(app, tenant, { name: 'Deleted', slug: testSlug('zones') })
      const bid = nextBid++
      await upsertBarsyVenues(app, seedAuthority(tenant), integrationId, [{ bid, name: 'Deleted' }])
      expect(
        (await mapBarsyVenue(app, seedAuthority(tenant), integrationId, bid, venue.id)).ok,
      ).toBe(true)
      const place = (id: string, salon: string) => ({
        placeId: id,
        placeNum: id,
        salonName: salon,
        isPublic: true,
      })
      const listed = ['1', '2', '3', '4', '5'].map((id) => place(id, 'Main'))
      await upsertPlaces(
        app,
        seedAuthority(tenant),
        integrationId,
        bid,
        [...listed, place('9', 'Garden')],
        {
          pagesOk: [true],
        },
      )
      expect((await zoneNamed(venue.id, 'Garden')).archivedAt).toBeNull()
      // Missing first, then deleted after a week of complete reads that do not list it.
      expect(
        await upsertPlaces(app, seedAuthority(tenant), integrationId, bid, listed, {
          pagesOk: [true],
        }),
      ).toMatchObject({ missing: 1, zonesChanged: false })
      expect((await zoneNamed(venue.id, 'Garden')).archivedAt).toBeNull()
      const weekLater = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000)
      expect(
        await upsertPlaces(app, seedAuthority(tenant), integrationId, bid, listed, {
          pagesOk: [true],
          now: weekLater,
        }),
      ).toMatchObject({ deleted: 1, zonesChanged: true })
      const { rows } = await owner.query<{ state: string }>(
        `select state from restro.places where integration_id = $1 and place_id = '9'`,
        [integrationId],
      )
      expect(rows[0]?.state).toBe('deleted')
      expect((await zoneNamed(venue.id, 'Garden')).archivedAt).not.toBeNull()
      expect((await zoneNamed(venue.id, 'Main')).archivedAt).toBeNull()
    })

    it('never touches a hand-made venue’s zones', async () => {
      const venue = await prepareVenue(app, tenant, { name: 'By hand', slug: testSlug('zones') })
      const made = await createArea(app, seedAuthority(tenant), venue.id, 'Empty room')
      expect(made.ok).toBe(true)
      const archived = await withTenantWrite(app, tenant, (tx) =>
        archiveEmptyZonesIn(tx, seedCan('tables.pos_tables', tenant, venue.id), {
          venueId: venue.id,
          now: new Date(),
        }),
      )
      expect(archived).toEqual([])
      expect(await shown(venue.id)).toEqual(['Empty room'])
    })

    const renameAreaOf = (zoneId: string, name: string) =>
      renameArea(app, seedAuthority(tenant), zoneId, name)
  },
)
