// Tables gone from the POS's floor, on a real Postgres as the restro_app role (#960, D195, D194
// §9): the owner's Remove now and the floor reading's automatic archive retire a gone table's code
// and keep its row, leaving out a table open for phones and a Payment table a payment holds; the
// link moves a POS table under a listed Guest table, which keeps its code, and is refused for a
// tagged or gone target and while either table is open for phones; the floor's notifications carry
// counts only, once per reading. Skipped without a database.

import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { archivedCodeFiles } from '../apply/pos-tables'
import { createArea, createTable } from '../apply/tables'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, type ServiceCommand } from './index'

const { publicKey } = generateKeyPairSync('x25519')

describe.skipIf(!hasDatabase)('gone tables and the link (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let managerId: string
  /** Twelve tables: the world's four and eight more, each a place of the POS's floor. */
  const all: `tb_${string}`[] = []

  beforeAll(async () => {
    world = await openServiceWorld('gone-tables')
    ownerId = await world.addUser('owner')
    managerId = await world.addUser('member')
    await world.addStaff(['tables.open_close'], managerId)
    const { rows } = await world.owner.query<{ area_id: string }>(
      'select area_id from restro.tables where id = $1',
      [world.tables[0]],
    )
    const areaId = rows[0]?.area_id as string
    all.push(...(world.tables as `tb_${string}`[]))
    for (let number = 5; number <= 12; number++) {
      const made = await createTable(world.app, seedAuthority(world.tenantId), {
        areaId,
        name: null,
        number: String(number),
      })
      if (!made.ok) throw new Error(`table refused: ${JSON.stringify(made)}`)
      all.push(made.table.id as `tb_${string}`)
    }
    // The venue now serves a till venue whose places are its twelve tables.
    await world.declareCapabilities({})
    const { rows: place } = await world.owner.query<{ integration_id: string }>(
      'select integration_id from restro.places where table_id = $1',
      [world.tables[0]],
    )
    for (const tableId of all.slice(4)) {
      await world.owner.query(
        `insert into restro.places (id, tenant_id, integration_id, bid, place_id, place_num, is_public, table_id)
         values ($1, $2, $3, 1, $4, $4, true, $1)`,
        [tableId, world.tenantId, place[0]?.integration_id, tableId],
      )
    }
    await world.owner.query(
      'update restro.barsy_venues set venue_id = $1 where tenant_id = $2 and bid = 1',
      [world.venueId, world.tenantId],
    )
  })

  afterAll(async () => {
    await world?.close()
  })

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const staff = (actor: ServiceActor): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor,
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const worker = (jobId = `jb-${randomUUID()}`): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId,
  })
  const run = async (command: ServiceCommand, context: ServiceContext = staff(user(ownerId))) =>
    (await applyService(world.app, command, context, { sealPublicKey: publicKey })).result
  const accepted = async (command: ServiceCommand, context?: ServiceContext) => {
    const result = await run(command, context)
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return result.details
  }
  const table = (index: number) => all[index] as `tb_${string}`

  const rowOf = async (tableId: string) => {
    const { rows } = await world.owner.query<{
      tag: string
      number: string | null
      code: string | null
      archived: boolean
    }>(
      `select tag, number, qr_code_hash as code, archived_at is not null as archived
         from restro.tables where id = $1`,
      [tableId],
    )
    return rows[0]
  }
  const gone = (tableIds: readonly string[]) =>
    world.owner.query(`update restro.places set state = 'missing' where table_id = any($1)`, [
      tableIds,
    ])
  /** A code for each (as tagging Guest issues one; the seeded tables have none). */
  const giveCodes = (tableIds: readonly string[]) =>
    world.owner.query(
      `update restro.tables set tag = 'guest', qr_token = replace(id, 'tb_', 'code_'),
              qr_code_hash = encode(sha256(convert_to(id, 'UTF8')), 'hex')
        where id = any($1)`,
      [tableIds],
    )
  const makePayment = (tableId: string) =>
    world.owner.query(
      `update restro.tables set tag = 'payment', qr_token = null, qr_code_hash = null, qr_code_sealed = null
        where id = $1`,
      [tableId],
    )
  /** A payment of a sitting on `guestTable`, entered at the Payment table `paymentTable`. */
  async function addPayment(
    guestTable: string,
    sittingId: string,
    paymentTable: string,
    state: 'entered' | 'captured',
  ) {
    const id = `py_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, currency, provider_kind, payment_table_id, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6, $7, 1450, 'EUR', 'sim-pay', $8,
          case when $6 = 'captured' then now() else null end, 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        guestTable,
        sittingId,
        state,
        createHash('sha256').update(id).digest('hex'),
        paymentTable,
      ],
    )
    await world.owner.query(
      `insert into restro.locks (tenant_id, venue_id, scope, key, holder, fence, taken_at, source, actor, job_id)
       values ($1, $2, 'payment_table', $3, $4, 1, now(), 'restro', 'system', 'test-seed')
       on conflict (tenant_id, scope, key) do update set holder = excluded.holder`,
      [world.tenantId, world.venueId, paymentTable, id],
    )
    return id
  }

  describe('Remove now and the automatic archive (D195 §2, §4)', () => {
    // 0: gone Guest; 1: gone Guest open for phones; 2: gone Payment a payment holds;
    // 3: gone Payment whose lease's holder is a captured payment; 4: listed Guest.
    let sittingOn1: string
    let codes: (string | null | undefined)[]

    beforeAll(async () => {
      await makePayment(table(2))
      await makePayment(table(3))
      const sittingOn4 = await world.openSitting(table(4))
      sittingOn1 = await world.openSitting(table(1))
      await addPayment(table(4), sittingOn4, table(2), 'entered')
      await addPayment(table(4), sittingOn4, table(3), 'captured')
      await giveCodes([table(0), table(1), table(4)])
      await gone([table(0), table(1), table(2), table(3)])
      codes = await Promise.all([0, 1, 4].map(async (index) => (await rowOf(table(index)))?.code))
    })

    const ids = () => [0, 1, 2, 3, 4].map(table)

    it('is the owner’s alone, with a fresh sign-in', async () => {
      expect(
        await run({ type: 'tables.remove_gone', tableIds: ids() }, staff(user(managerId))),
      ).toMatchObject({ status: 'refused', code: 'permission_denied' })
      expect(
        await run(
          { type: 'tables.remove_gone', tableIds: ids() },
          { ...staff(user(ownerId)), signedInAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        ),
      ).toMatchObject({ status: 'refused' })
      expect((await rowOf(table(0)))?.archived).toBe(false)
    })

    it('archives the gone tables at once, retires their codes, keeps the rows, and leaves out an open sitting and a held Payment table', async () => {
      expect(await accepted({ type: 'tables.remove_gone', tableIds: ids() })).toEqual({
        archived: 2,
        left: 2,
      })
      expect(await Promise.all(ids().map(async (id) => (await rowOf(id))?.archived))).toEqual([
        true,
        false,
        false,
        true,
        false,
      ])
      // The row keeps its code hash (D83); the token job is handed its files.
      expect((await rowOf(table(0)))?.code).toBe(codes[0])
      expect(
        await archivedCodeFiles(world.app, seedAuthority(world.tenantId, 'floor'), {
          venueId: world.venueId,
          tableIds: ids(),
        }),
      ).toEqual(expect.arrayContaining([codes[0]]))
      expect(
        await archivedCodeFiles(world.app, seedAuthority(world.tenantId, 'floor'), {
          venueId: world.venueId,
          tableIds: [table(1), table(4)],
        }),
      ).toEqual([])
      const { rows } = await world.owner.query(
        `select reason, details from restro.log_entries
          where venue_id = $1 and kind = 'settings.changed' and reason = 'tables_removed'`,
        [world.venueId],
      )
      expect(rows).toEqual([{ reason: 'tables_removed', details: { archived: 2, left: 2 } }])
      // Again: nothing left to archive now, the two still left out.
      expect(await accepted({ type: 'tables.remove_gone', tableIds: ids() })).toEqual({
        archived: 0,
        left: 2,
      })
    })

    it('archives automatically what Remove now left out, once that ends', async () => {
      const archive = {
        type: 'floor.archive_gone' as const,
        tableIds: [table(1), table(2)],
      }
      expect(await accepted(archive, worker())).toEqual({ archived: 0, left: 2 })
      await world.owner.query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1`,
        [sittingOn1],
      )
      expect(await accepted(archive, worker())).toEqual({ archived: 1, left: 1 })
      expect((await rowOf(table(1)))?.archived).toBe(true)
      expect((await rowOf(table(1)))?.code).toBe(codes[1])
      // The payment is over: the Payment table goes too.
      await world.owner.query(
        `update restro.payments set state = 'captured', settled_at = now() where payment_table_id = $1`,
        [table(2)],
      )
      expect(await accepted(archive, worker())).toEqual({ archived: 1, left: 0 })
      const { rows } = await world.owner.query(
        `select count(*)::int as n from restro.log_entries
          where venue_id = $1 and kind = 'settings.changed' and reason = 'tables_archived'`,
        [world.venueId],
      )
      expect(rows[0]?.n).toBe(2)
    })

    it('never archives a table that is listed', async () => {
      expect(
        await accepted({ type: 'floor.archive_gone', tableIds: [table(4)] }, worker()),
      ).toEqual({ archived: 0, left: 0 })
      expect((await rowOf(table(4)))?.archived).toBe(false)
      expect((await rowOf(table(4)))?.code).toBe(codes[2])
    })
  })

  describe('the link (D194 §9)', () => {
    // 5: listed Guest; 6: listed Not assigned; 7: listed Guest; 8: listed Payment;
    // 9: gone Not assigned; 10: listed Not assigned.
    beforeAll(async () => {
      await world.owner.query(
        `update restro.tables set tag = 'not_assigned', is_new = true, qr_token = null, qr_code_hash = null, qr_code_sealed = null
          where id = any($1)`,
        [[table(6), table(9), table(10)]],
      )
      await makePayment(table(8))
      await giveCodes([table(5)])
      await gone([table(9)])
    })

    it('is refused for a Guest, Payment or gone target, and while either is open for phones', async () => {
      const link = (toTableId: `tb_${string}`, tableId = table(5)) =>
        run({ type: 'table.link', tableId, toTableId })
      expect(await link(table(7))).toMatchObject({ status: 'refused', code: 'table_tagged' })
      expect(await link(table(8))).toMatchObject({ status: 'refused', code: 'table_tagged' })
      expect(await link(table(9))).toMatchObject({ status: 'refused', code: 'table_vanished' })
      expect(await link(table(6), table(6))).toMatchObject({ code: 'invalid_command' })
      expect(await link(table(5), table(10))).toMatchObject({ code: 'not_guest' })
      const sitting = await world.openSitting(table(5))
      expect(await link(table(6))).toMatchObject({ status: 'refused', code: 'table_open' })
      await world.owner.query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1`,
        [sitting],
      )
      expect(
        await run(
          { type: 'table.link', tableId: table(5), toTableId: table(6) },
          staff(user(managerId)),
        ),
      ).toMatchObject({ code: 'permission_denied' })
      expect((await rowOf(table(6)))?.archived).toBe(false)
    })

    it('never waits for another venue’s table, which it does not have', async () => {
      const authority = seedAuthority(world.tenantId)
      const venue = await prepareVenue(world.app, world.tenantId, {
        name: 'Terrace',
        slug: testSlug('gone-tables-other'),
      })
      const area = await createArea(world.app, authority, venue.id, 'Hall')
      if (!area.ok) throw new Error('area refused')
      const areaId = area.area.id
      const made = await createTable(world.app, authority, { areaId, name: null, number: '1' })
      if (!made.ok) throw new Error('table refused')
      const theirs = made.table.id as `tb_${string}`
      const busy = await world.owner.connect()
      const sitting = newId('st')
      await world.owner.query(
        `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
         values ($1, $2, $3, $4, current_date, 'one', 'restro', 'system', 'test-seed')`,
        [sitting, world.tenantId, venue.id, theirs],
      )
      try {
        await busy.query('begin')
        await busy.query('select id from restro.tables where id = $1 for update', [theirs])
        await busy.query('select id from restro.sittings where id = $1 for update', [sitting])
        for (const [tableId, toTableId] of [
          [table(5), theirs],
          [theirs, table(6)],
        ] as const) {
          expect(await run({ type: 'table.link', tableId, toTableId })).toMatchObject({
            status: 'refused',
            code: 'table_missing',
          })
        }
      } finally {
        await busy.query('rollback')
        busy.release()
      }
    })

    it('moves the POS table’s place under the Guest table, which keeps its code; the mirror’s row is archived', async () => {
      const guest = await rowOf(table(5))
      expect(
        await accepted({ type: 'table.link', tableId: table(5), toTableId: table(6) }),
      ).toEqual({ linked: true })
      const { rows: placesNow } = await world.owner.query<{ id: string; table_id: string | null }>(
        'select id, table_id from restro.places where id = any($1) order by id',
        [[table(5), table(6)]],
      )
      expect(new Map(placesNow.map((place) => [place.id, place.table_id]))).toEqual(
        new Map([
          [table(5), null],
          [table(6), table(5)],
        ]),
      )
      expect(await rowOf(table(5))).toEqual({
        tag: 'guest',
        number: '7',
        code: guest?.code,
        archived: false,
      })
      expect(await rowOf(table(6))).toMatchObject({ tag: 'not_assigned', archived: true })
      const { rows } = await world.owner.query(
        `select reason from restro.log_entries where table_id = $1 and kind = 'settings.changed'`,
        [table(5)],
      )
      expect(rows).toEqual([{ reason: 'table_linked' }])
    })
  })

  describe('the floor’s notifications', () => {
    const integrationId = 'in_floortest1'

    it('raise one alert of each kind per reading, carrying the count only', async () => {
      const jobId = `jb-${randomUUID()}`
      for (let time = 0; time < 2; time++) {
        await accepted({ type: 'floor.tables_new', count: 3, integrationId }, worker(jobId))
        await accepted({ type: 'floor.tables_gone', count: 79, integrationId }, worker(jobId))
      }
      const { rows } = await world.owner.query(
        `select kind, permission, details from restro.alerts where venue_id = $1 and job_id = $2 order by kind`,
        [world.venueId, jobId],
      )
      expect(rows).toEqual([
        {
          kind: 'floor_tables_gone',
          permission: 'settings.payment_tables',
          details: { count: 79, integrationId },
        },
        {
          kind: 'floor_tables_new',
          permission: 'settings.payment_tables',
          details: { count: 3, integrationId },
        },
      ])
      // Only the worker raises them.
      expect(await run({ type: 'floor.tables_gone', count: 1, integrationId })).toMatchObject({
        status: 'refused',
      })
    })
  })
})
