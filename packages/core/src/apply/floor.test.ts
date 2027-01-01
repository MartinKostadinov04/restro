// Integration tests of the floor reading's writer (#71) as the restro_app role on a real Postgres:
// a complete reading becomes the venue's bars and tables, an incomplete one writes nothing (rule 6,
// by property), a vanished table is marked and never deleted, a listed-again one comes back, an
// empty floor is held, new tables start Not assigned (D194), the venue's source tags payment tables
// once while the POS's own mark only sets a hint, and two venues share one instance by picking
// different halls or bars. Skipped without a database.

import { areas, bars, createPool, type DbPool, places, venueTables, withTenant } from '@restro/db'
import fc from 'fast-check'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { type Floor, NO_SERVICE_CAPABILITIES, posRef, type Reading } from '../connectors/service'
import { newId } from '../ids'
import { readServiceCapabilities } from '../service-capabilities-config'
import { prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { mapBarsyVenue, upsertBarsyVenues } from './barsy-venues'
import { applyFloor, setFloorSource } from './floor'
import { createIntegration } from './sources'
import { readSyncState, updateSyncState } from './sync-config'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

interface T {
  readonly pos: string
  readonly name: string
  readonly area: string | null
  readonly bar: string | null
  readonly payment?: boolean | null
}

function floorOf(tables: readonly T[], barList: readonly (readonly [string, string])[]): Floor {
  return {
    tables: tables.map((table) => ({
      ref: posRef(table.pos),
      name: table.name,
      area: table.area,
      bar: table.bar === null ? null : posRef(table.bar),
      paymentTable: table.payment ?? null,
    })),
    bars: barList.map(([key, name]) => ({ ref: posRef(key), name })),
  }
}

const complete = (value: Floor): Reading<Floor> => ({ complete: true, value })

const BARS = [
  ['b-main', 'Main bar'],
  ['b-up', 'Upstairs'],
] as const

const FLOOR = floorOf(
  [
    { pos: 't1', name: '1', area: 'Main hall', bar: 'b-main' },
    { pos: 't2', name: '2', area: 'Main hall', bar: 'b-main' },
    { pos: 't3', name: '3', area: 'Upstairs', bar: 'b-up' },
    { pos: 't4', name: '4', area: 'Upstairs', bar: 'b-up' },
    { pos: 'p1', name: 'PM1', area: 'Main hall', bar: 'b-main' },
    { pos: 'p2', name: 'PU1', area: 'Upstairs', bar: 'b-up' },
  ],
  BARS,
)

describe.skipIf(!hasDatabase)('the floor reading (as the restro_app role)', () => {
  const tenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let nextBid = 1

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-floor-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Floor club' })
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenant])
      await owner.end()
    }
  })

  /** A POS instance of its own, so one test's tables are never another's. */
  let nextHost = 1
  const instance = async () =>
    (
      await createIntegration(app, seedAuthority(tenant), {
        kind: 'sim',
        host: `floor-${nextHost++}.test`,
      })
    ).id

  /** A venue served by a fresh till venue of an instance (a new one unless given). */
  async function venue(name: string, integrationId?: string) {
    const instanceId = integrationId ?? (await instance())
    const created = await prepareVenue(app, tenant, { name, slug: testSlug('floor') })
    const bid = nextBid++
    await upsertBarsyVenues(app, seedAuthority(tenant), instanceId, [{ bid, name }])
    const mapped = await mapBarsyVenue(app, seedAuthority(tenant), instanceId, bid, created.id)
    expect(mapped.ok).toBe(true)
    return { venueId: created.id, bid, integrationId: instanceId }
  }

  const read = (at: { bid: number; integrationId: string }, reading: Reading<Floor>, now?: Date) =>
    applyFloor(app, seedAuthority(tenant, 'floor'), {
      integrationId: at.integrationId,
      bid: at.bid,
      jobId: newId('jb'),
      reading,
      ...(now === undefined ? {} : { now }),
    })

  // Each read in a fixed order, so that two of them can be compared.
  const tablesOf = (venueId: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(venueTables)
        .where(eqVenue(venueTables.venueId, venueId))
        .orderBy(venueTables.id),
    )
  const barsOf = (venueId: string) =>
    withTenant(app, tenant, (tx) =>
      tx.select().from(bars).where(eqVenue(bars.venueId, venueId)).orderBy(bars.id),
    )
  const placesOf = (bid: number) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(places)
        .where(eqVenue(places.bid, bid))
        .orderBy(places.tableId, places.placeId),
    )

  it('writes the bars and tables of a complete reading, each table with its bar', async () => {
    const at = await venue('Demo Bar')
    const { venueId, bid } = at
    const result = await read(at, complete(FLOOR))
    if (result.kind !== 'applied') throw new Error(`not applied: ${JSON.stringify(result)}`)
    expect(result).toMatchObject({ listed: 6, tablesCreated: 6, barsCreated: 2, held: null })
    const tables = await tablesOf(venueId)
    const stored = await barsOf(venueId)
    expect(tables).toHaveLength(6)
    expect(stored.map((bar) => bar.name).sort()).toEqual(['Main bar', 'Upstairs'])
    const byNumber = new Map(tables.map((table) => [table.number, table]))
    const barName = (tableNumber: string) =>
      stored.find((bar) => bar.id === byNumber.get(tableNumber)?.barId)?.name
    expect(barName('1')).toBe('Main bar')
    expect(barName('4')).toBe('Upstairs')
    // The halls became areas, keyed by their name.
    const rows = await withTenant(app, tenant, (tx) =>
      tx.select().from(areas).where(eqVenue(areas.venueId, venueId)),
    )
    expect(rows.map((area) => area.name).sort()).toEqual(['Main hall', 'Upstairs'])
    // The POS's own ids stay in `places` (rule 3), never in the platform's rows.
    expect(JSON.stringify(tables)).not.toContain('"t1"')
    expect((await placesOf(bid)).map((place) => place.placeId).sort()).toContain('t1')
  })

  it('changes nothing when the same reading comes again', async () => {
    const at = await venue('Repeat Bar')
    const { venueId } = at
    await read(at, complete(FLOOR))
    const before = JSON.stringify([await tablesOf(venueId), await barsOf(venueId)])
    const again = await read(at, complete(FLOOR))
    expect(again).toMatchObject({
      kind: 'applied',
      tablesCreated: 0,
      tablesUpdated: 0,
      barsCreated: 0,
    })
    expect(JSON.stringify([await tablesOf(venueId), await barsOf(venueId)])).toBe(before)
  })

  it('writes nothing for a reading that is not complete (rule 6), whatever it lists', async () => {
    const at = await venue('Partial Bar')
    const { venueId, bid } = at
    await read(at, complete(FLOOR))
    const before = JSON.stringify([
      await tablesOf(venueId),
      await barsOf(venueId),
      await placesOf(bid),
    ])
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 40 }), async (reason) => {
        const result = await read(at, { complete: false, reason })
        expect(result).toEqual({ kind: 'incomplete', reason })
        expect(
          JSON.stringify([await tablesOf(venueId), await barsOf(venueId), await placesOf(bid)]),
        ).toBe(before)
      }),
      { numRuns: 15 },
    )
  })

  it('marks a table that vanished missing, never deletes it, and brings it back when listed again', async () => {
    const at = await venue('Vanish Bar')
    const { venueId, bid } = at
    await read(at, complete(FLOOR))
    const before = await tablesOf(venueId)
    const t3 = (await placesOf(bid)).find((place) => place.placeId === 't3')
    const shrunk = floorOf(
      [
        { pos: 't1', name: '1', area: 'Main hall', bar: 'b-main' },
        { pos: 't2', name: '2', area: 'Main hall', bar: 'b-main' },
        { pos: 't3', name: '3', area: 'Upstairs', bar: 'b-up' },
        { pos: 'p1', name: 'PM1', area: 'Main hall', bar: 'b-main' },
        { pos: 'p2', name: 'PU1', area: 'Upstairs', bar: 'b-up' },
      ],
      BARS,
    )
    const gone = await read(at, complete(shrunk))
    expect(gone).toMatchObject({ kind: 'applied', held: null })
    const t4Table = (await placesOf(bid)).find((place) => place.placeId === 't4')
    if (gone.kind !== 'applied') throw new Error('not applied')
    expect(gone.vanished).toEqual([t4Table?.tableId])
    expect((await placesOf(bid)).find((place) => place.placeId === 't4')?.state).toBe('missing')
    // The table is still there, not archived, and its code is untouched.
    const after = await tablesOf(venueId)
    expect(after).toHaveLength(before.length)
    expect(after.find((table) => table.id === t4Table?.tableId)?.archivedAt).toBeNull()
    expect(t3?.state).toBe('active')

    const back = await read(at, complete(FLOOR))
    if (back.kind !== 'applied') throw new Error('not applied')
    expect(back.returned).toEqual([t4Table?.tableId])
    expect((await placesOf(bid)).find((place) => place.placeId === 't4')?.state).toBe('active')
  })

  it('holds an empty floor: nothing goes missing', async () => {
    const at = await venue('Empty Bar')
    const { bid } = at
    await read(at, complete(FLOOR))
    const empty = await read(at, complete(floorOf([], [])))
    expect(empty).toMatchObject({ kind: 'applied', vanished: [], held: { reason: 'empty_read' } })
    // The hold carries its counts, for the run's `absence_held` (#942).
    if (empty.kind !== 'applied') throw new Error('not applied')
    const active = (await placesOf(bid)).length
    expect(empty.held).toEqual({ reason: 'empty_read', wouldHide: active, active })
    expect((await placesOf(bid)).every((place) => place.state === 'active')).toBe(true)
  })

  it('writes only bars the POS reports: none made up, a table with no bar has none (D124 §1)', async () => {
    const at = await venue('No Bars Bar')
    const { venueId } = at
    const result = await read(
      at,
      complete(floorOf([{ pos: 'n1', name: '1', area: 'Hall', bar: null }], [])),
    )
    expect(result).toMatchObject({ kind: 'applied', barsCreated: 0 })
    expect(await barsOf(venueId)).toHaveLength(0)
    expect((await tablesOf(venueId))[0]?.barId).toBeNull()
  })

  it("follows a bar's name from the POS and archives a bar the POS no longer lists (never deletes)", async () => {
    const at = await venue('Bars Bar')
    const { venueId } = at
    await read(at, complete(FLOOR))
    const renamed = floorOf(
      [
        { pos: 't1', name: '1', area: 'Main hall', bar: 'b-main' },
        { pos: 't2', name: '2', area: 'Main hall', bar: 'b-main' },
        { pos: 't3', name: '3', area: 'Upstairs', bar: 'b-main' },
        { pos: 't4', name: '4', area: 'Upstairs', bar: 'b-main' },
        { pos: 'p1', name: 'PM1', area: 'Main hall', bar: 'b-main' },
        { pos: 'p2', name: 'PU1', area: 'Upstairs', bar: 'b-main' },
      ],
      [['b-main', 'Front bar']],
    )
    const result = await read(at, complete(renamed))
    expect(result).toMatchObject({ kind: 'applied', barsArchived: 1 })
    const stored = await barsOf(venueId)
    expect(stored).toHaveLength(2)
    expect(stored.find((bar) => bar.sourceKey === 'b-main')?.name).toBe('Front bar')
    expect(stored.find((bar) => bar.sourceKey === 'b-up')?.archivedAt).not.toBeNull()
    expect(
      (await tablesOf(venueId)).every(
        (table) => table.barId === stored.find((b) => b.sourceKey === 'b-main')?.id,
      ),
    ).toBe(true)
  })

  it("tags the venue's source's payment tables Payment once, hidden; the POS's own mark sets no tag", async () => {
    const at = await venue('Payment Bar')
    const { venueId, bid } = at
    await setFloorSource(app, seedAuthority(tenant), {
      venueId,
      source: { halls: null, bars: null, paymentTables: ['PM1', 'PU1'] },
    })
    await read(at, complete(FLOOR))
    const tables = await tablesOf(venueId)
    const marked = tables.filter((table) => table.isPaymentTable)
    expect(marked.map((table) => table.number).sort()).toEqual(['PM1', 'PU1'])
    expect(marked.every((table) => table.tag === 'payment' && table.hidden)).toBe(true)
    // Every other new POS table starts Not assigned, with the New badge (D194 §2, §3).
    const others = tables.filter((table) => !table.isPaymentTable)
    expect(others).toHaveLength(4)
    expect(others.every((table) => table.tag === 'not_assigned' && table.isNew)).toBe(true)
    // A manager's later change stays: the source names tables only for the first time.
    await owner.query(`update restro.tables set tag = 'not_assigned' where id = $1`, [
      marked[0]?.id,
    ])
    await read(at, complete(FLOOR))
    expect((await tablesOf(venueId)).filter((table) => table.isPaymentTable)).toHaveLength(1)
    // The POS's own payment mark is kept on its place as a hint, never a tag (D194 §4).
    const marking = floorOf(
      FLOOR.tables.map((table) => ({
        pos: table.ref.pos,
        name: table.name,
        area: table.area,
        bar: table.bar?.pos ?? null,
        payment: table.name === 'PM1' || table.name === '1',
      })),
      BARS,
    )
    const before = await tablesOf(venueId)
    await read(at, complete(marking))
    const after = await tablesOf(venueId)
    expect(after.map((table) => [table.id, table.tag]).sort()).toEqual(
      before.map((table) => [table.id, table.tag]).sort(),
    )
    const flagged = (await placesOf(bid)).filter((place) => place.paymentFlag === true)
    expect(flagged.map((place) => place.placeId).sort()).toEqual(['p1', 't1'])
  })

  it('lets two venues share one instance, each picking its halls or its bars', async () => {
    const first = await venue('Club')
    const second = await venue('Restaurant', first.integrationId)
    await setFloorSource(app, seedAuthority(tenant), {
      venueId: first.venueId,
      source: { halls: ['Main hall'], bars: null, paymentTables: [] },
    })
    await setFloorSource(app, seedAuthority(tenant), {
      venueId: second.venueId,
      source: { halls: null, bars: ['b-up'], paymentTables: [] },
    })
    const a = await read(first, complete(FLOOR))
    const b = await read(second, complete(FLOOR))
    expect(a).toMatchObject({ kind: 'applied', listed: 3 })
    expect(b).toMatchObject({ kind: 'applied', listed: 3, skippedClaimed: 0 })
    expect((await tablesOf(first.venueId)).map((table) => table.number).sort()).toEqual([
      '1',
      '2',
      'PM1',
    ])
    expect((await tablesOf(second.venueId)).map((table) => table.number).sort()).toEqual([
      '3',
      '4',
      'PU1',
    ])
    // Each venue has only the bar it serves.
    expect((await barsOf(first.venueId)).map((bar) => bar.name)).toEqual(['Main bar'])
    expect((await barsOf(second.venueId)).map((bar) => bar.name)).toEqual(['Upstairs'])
  })

  it('serves a table to one venue only: the second venue skips what the first has', async () => {
    const first = await venue('First')
    const second = await venue('Second', first.integrationId)
    await read(first, complete(FLOOR))
    const overlapping = await read(second, complete(FLOOR))
    expect(overlapping).toMatchObject({ kind: 'applied', listed: 0, skippedClaimed: 6 })
    expect(await tablesOf(second.venueId)).toHaveLength(0)
  })

  it("records the connector's declaration with a complete reading, once, leaving config.sync alone (#78)", async () => {
    const at = await venue('Capabilities Bar')
    const cursor = '2026-10-26T20:00:00.000+00:00'
    expect(
      await updateSyncState(app, seedAuthority(tenant), at.integrationId, at.bid, { cursor }),
    ).toBe(true)
    const configOf = async () =>
      (
        await owner.query('select config from restro.integrations where id = $1', [
          at.integrationId,
        ])
      ).rows[0]?.config
    const declared = { ...NO_SERVICE_CAPABILITIES, notesReachTicket: true }
    const tick = (capabilities: typeof declared, reading: Reading<Floor> = complete(FLOOR)) =>
      applyFloor(app, seedAuthority(tenant, 'floor'), {
        integrationId: at.integrationId,
        bid: at.bid,
        jobId: newId('jb'),
        reading,
        capabilities,
      })

    // Rule 6: an incomplete reading records nothing either.
    expect(await tick(declared, { complete: false, reason: 'page 2 failed' })).toMatchObject({
      kind: 'incomplete',
    })
    expect(readServiceCapabilities(await configOf())).toEqual({
      notesReachTicket: false,
      firstItemsOpenBill: false,
      recordTipOnClose: false,
      closeWithPaymentType: false,
      moveLinesToTable: false,
      electronicReceipt: false,
      electronicReceiptFile: false,
      severalBillsPerTable: false,
      closeWithSeveralPayments: false,
      prepaymentReceipt: false,
      advanceDiscountOnClose: false,
    })

    expect(await tick(declared)).toMatchObject({ kind: 'applied', capabilitiesRecorded: true })
    const config = await configOf()
    expect(readServiceCapabilities(config)).toEqual({
      notesReachTicket: true,
      firstItemsOpenBill: false,
      recordTipOnClose: false,
      closeWithPaymentType: false,
      moveLinesToTable: false,
      electronicReceipt: false,
      electronicReceiptFile: false,
      severalBillsPerTable: false,
      closeWithSeveralPayments: false,
      prepaymentReceipt: false,
      advanceDiscountOnClose: false,
    })
    expect(config.service_capabilities).toMatchObject({ notes_reach_ticket: true })
    expect(readSyncState(config, at.bid)).toEqual({ cursor })

    // The same declaration writes nothing again; a changed one is recorded.
    expect(await tick(declared)).toMatchObject({ capabilitiesRecorded: false })
    expect(
      await tick({ ...declared, notesReachTicket: false, firstItemsOpenBill: true }),
    ).toMatchObject({ capabilitiesRecorded: true })
    expect(readServiceCapabilities(await configOf())).toEqual({
      notesReachTicket: false,
      firstItemsOpenBill: true,
      recordTipOnClose: false,
      closeWithPaymentType: false,
      moveLinesToTable: false,
      electronicReceipt: false,
      electronicReceiptFile: false,
      severalBillsPerTable: false,
      closeWithSeveralPayments: false,
      prepaymentReceipt: false,
      advanceDiscountOnClose: false,
    })
    expect(readSyncState(await configOf(), at.bid)).toEqual({ cursor })
  })

  describe('tables gone from the floor (D195, #960)', () => {
    const DAY = 24 * 60 * 60 * 1000
    const T0 = new Date('2026-11-01T20:00:00.000Z')
    const at = (ms: number) => new Date(T0.getTime() + ms)

    /** A floor of `count` tables, `g1`…, in one hall, at one bar. */
    const bigFloor = (keys: readonly string[]) =>
      floorOf(
        keys.map((key) => ({ pos: key, name: key.toUpperCase(), area: 'Hall', bar: 'b-main' })),
        [['b-main', 'Main bar']],
      )
    const keysOf = (count: number, from = 1) =>
      Array.from({ length: count }, (_, index) => `g${from + index}`)

    /** Tags these tables Guest with a code (as the Table manager would) and some others Payment. */
    async function tag(guest: readonly string[], payment: readonly string[]) {
      await owner.query(
        `update restro.tables set tag = 'guest', qr_token = replace(id, 'tb_', 'code_'), qr_code_hash = encode(sha256(convert_to(id, 'UTF8')), 'hex') where id = any($1)`,
        [guest],
      )
      await owner.query(`update restro.tables set tag = 'payment' where id = any($1)`, [payment])
    }

    const byPlace = async (bid: number) =>
      new Map((await placesOf(bid)).map((place) => [place.placeId, place]))
    const codesOf = async (venueId: string) =>
      (await tablesOf(venueId))
        .map((table) => [table.id, table.tag, table.qrCodeHash, table.archivedAt] as const)
        .sort()

    it('makes 79 of 92 tables gone at once, keeping their tags and codes, archiving none', async () => {
      const where = await venue('Big Club')
      const all = keysOf(92)
      const first = await read(where, complete(bigFloor(all)), T0)
      if (first.kind !== 'applied') throw new Error('not applied')
      expect(first.newTables).toBe(92)
      const tableOf = await byPlace(where.bid)
      const ids = all.map((key) => tableOf.get(key)?.tableId as string)
      await tag(ids.slice(0, 60), ids.slice(60, 70))
      const before = await codesOf(where.venueId)

      const kept = all.slice(79)
      const gone = await read(where, complete(bigFloor(kept)), at(DAY))
      if (gone.kind !== 'applied') throw new Error('not applied')
      // A complete reading is adopted, however many tables it no longer lists (the 30% hold is gone).
      expect(gone.held).toBeNull()
      expect([...gone.vanished].sort()).toEqual(ids.slice(0, 79).sort())
      expect(gone.dueForArchive).toEqual([])
      expect(gone.newTables).toBe(0)
      const places = await byPlace(where.bid)
      for (const key of all.slice(0, 79)) {
        expect(places.get(key)).toMatchObject({
          state: 'missing',
          missingSince: at(DAY),
          missingReads: 1,
        })
      }
      for (const key of kept) {
        expect(places.get(key)).toMatchObject({
          state: 'active',
          missingReads: 0,
          missingSince: null,
        })
      }
      // Tags and codes are kept, nothing is archived, and the gone Guest tables count nowhere.
      expect(await codesOf(where.venueId)).toEqual(before)
      // (`tableCountsAsGuest`, service/guest-tables.ts: tagged Guest and its place not missing.)
      const { rows: guests } = await owner.query(
        `select t.id from restro.tables t
          where t.venue_id = $1 and t.tag = 'guest'
            and not exists (select 1 from restro.places p where p.table_id = t.id and p.state = 'missing')`,
        [where.venueId],
      )
      expect(guests).toEqual([])

      // The next complete reading counts a second miss, from the same start.
      const again = await read(where, complete(bigFloor(kept)), at(2 * DAY))
      if (again.kind !== 'applied') throw new Error('not applied')
      expect(again.vanished).toEqual([])
      expect(again.dueForArchive).toEqual([])
      const counted = await byPlace(where.bid)
      for (const key of all.slice(0, 79)) {
        expect(counted.get(key)).toMatchObject({ missingSince: at(DAY), missingReads: 2 })
      }

      // A reading that lists 10 of them again brings those back, with their tags and codes.
      const back = all.slice(0, 10)
      const returned = await read(where, complete(bigFloor([...back, ...kept])), at(3 * DAY))
      if (returned.kind !== 'applied') throw new Error('not applied')
      expect([...returned.returned].sort()).toEqual(ids.slice(0, 10).sort())
      expect(returned.newTables).toBe(0)
      const after = await byPlace(where.bid)
      for (const key of back) {
        expect(after.get(key)).toMatchObject({
          state: 'active',
          missingSince: null,
          missingReads: 0,
        })
      }
      for (const key of all.slice(10, 79)) {
        expect(after.get(key)).toMatchObject({ state: 'missing', missingReads: 3 })
      }
      expect(await codesOf(where.venueId)).toEqual(before)
    })

    it('is due for the archive only after 7 days and 3 complete readings', async () => {
      const where = await venue('Slow Club')
      await read(where, complete(FLOOR), T0)
      const t4 = (await byPlace(where.bid)).get('t4')?.tableId
      const without = floorOf(
        FLOOR.tables
          .filter((table) => table.ref.pos !== 't4')
          .map((table) => ({
            pos: table.ref.pos,
            name: table.name,
            area: table.area,
            bar: table.bar?.pos ?? null,
          })),
        BARS,
      )
      const due = async (when: Date) => {
        const result = await read(where, complete(without), when)
        if (result.kind !== 'applied') throw new Error('not applied')
        return result.dueForArchive
      }
      expect(await due(T0)).toEqual([]) // 1 reading
      // A reading with a failed page concludes nothing and counts nothing (rule 6).
      expect(await read(where, { complete: false, reason: 'page 2 failed' }, at(8 * DAY))).toEqual({
        kind: 'incomplete',
        reason: 'page 2 failed',
      })
      expect((await byPlace(where.bid)).get('t4')?.missingReads).toBe(1)
      expect(await due(at(8 * DAY))).toEqual([]) // 7 days, 2 readings
      // A reading that lists no tables concludes nothing and counts nothing either.
      const empty = await read(where, complete(floorOf([], [])), at(9 * DAY))
      expect(empty).toMatchObject({
        kind: 'applied',
        held: { reason: 'empty_read' },
        dueForArchive: [],
      })
      expect((await byPlace(where.bid)).get('t4')).toMatchObject({
        state: 'missing',
        missingReads: 2,
      })
      expect(await due(at(9 * DAY))).toEqual([t4]) // 7 days, 3 readings
      // The reading only names it: the archive is the service command's.
      expect(
        (await tablesOf(where.venueId)).find((table) => table.id === t4)?.archivedAt,
      ).toBeNull()
    })

    it('is not due after 3 readings within 7 days, and is at the 7th day', async () => {
      const where = await venue('Fast Club')
      await read(where, complete(FLOOR), T0)
      const t4 = (await byPlace(where.bid)).get('t4')?.tableId
      const without = floorOf(
        FLOOR.tables
          .filter((table) => table.ref.pos !== 't4')
          .map((table) => ({
            pos: table.ref.pos,
            name: table.name,
            area: table.area,
            bar: table.bar?.pos ?? null,
          })),
        BARS,
      )
      const due = async (when: Date) => {
        const result = await read(where, complete(without), when)
        if (result.kind !== 'applied') throw new Error('not applied')
        return result.dueForArchive
      }
      expect(await due(T0)).toEqual([])
      expect(await due(at(60_000))).toEqual([])
      expect(await due(at(120_000))).toEqual([]) // 3 readings, minutes apart
      expect(await due(at(7 * DAY - 1))).toEqual([])
      expect(await due(at(7 * DAY))).toEqual([t4])
    })

    it('brings an archived table back Not assigned, New and without a code', async () => {
      const where = await venue('Back Club')
      await read(where, complete(FLOOR), T0)
      const t4 = (await byPlace(where.bid)).get('t4')?.tableId as string
      await tag([t4], [])
      await owner.query(
        `update restro.tables set archived_at = now(), is_new = false where id = $1`,
        [t4],
      )
      await owner.query(
        `update restro.places set state = 'missing', missing_reads = 3 where table_id = $1`,
        [t4],
      )
      const back = await read(where, complete(FLOOR), at(DAY))
      if (back.kind !== 'applied') throw new Error('not applied')
      expect(back.newTables).toBe(1)
      expect((await tablesOf(where.venueId)).find((table) => table.id === t4)).toMatchObject({
        archivedAt: null,
        tag: 'not_assigned',
        isNew: true,
        qrCodeHash: null,
        qrToken: null,
      })
    })
  })

  it('answers not_linked for a till venue that serves no venue', async () => {
    const integrationId = await instance()
    const bid = nextBid++
    await upsertBarsyVenues(app, seedAuthority(tenant), integrationId, [{ bid, name: 'Unmapped' }])
    expect(await read({ bid, integrationId }, complete(FLOOR))).toMatchObject({
      kind: 'not_linked',
    })
  })

  it('refuses a bad id before touching the database', async () => {
    const integrationId = await instance()
    await expect(
      applyFloor(app, seedAuthority(tenant, 'floor'), {
        integrationId: 'nope',
        bid: 1,
        jobId: newId('jb'),
        reading: complete(FLOOR),
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      applyFloor(app, seedAuthority(tenant, 'floor'), {
        integrationId,
        bid: 1,
        jobId: 'job',
        reading: complete(FLOOR),
      }),
    ).rejects.toThrow(TypeError)
  })
})

import { type AnyColumn, eq as drizzleEq } from 'drizzle-orm'

function eqVenue(column: AnyColumn, value: string | number) {
  return drizzleEq(column, value)
}
