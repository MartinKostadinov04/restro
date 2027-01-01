// A table's tag on a real Postgres, as the restro_app role (#959, D194, D195): the owner's
// `table.set_tag` issues a code when a table becomes Guest and retires it when it leaves, clears
// the New badge, is logged, is refused while the table is open for phones and on a hand-made venue;
// only a Guest table is opened for phones, and only a Guest table that is not gone counts in paying
// readiness, on Tonight and in the reservations table picker. Skipped without a database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { MODULES_BEFORE_THE_SWITCH } from '../modules'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, readTonight, type ServiceCommand } from './index'
import { paymentTableFacts } from './payment-connection'
import { readPlanEditor } from './reservations/plan-editor-read'

const { publicKey } = generateKeyPairSync('x25519')

describe.skipIf(!hasDatabase)('table tags (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let managerId: string

  beforeAll(async () => {
    world = await openServiceWorld('table-tags')
    await world.openAroundTheClock()
    ownerId = await world.addUser('owner')
    // A member whose venue role may open tables but not change payment tables or tags.
    managerId = await world.addUser('member')
    await world.addStaff(['tables.open_close'], managerId)
  })

  afterAll(async () => {
    await world?.close()
  })

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const context = (actor: ServiceActor, signedInAt = new Date()) =>
    ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt,
    }) satisfies ServiceContext
  const run = async (command: ServiceCommand, actor: ServiceActor = user(ownerId)) =>
    (await applyService(world.app, command, context(actor), { sealPublicKey: publicKey })).result
  const accepted = async (command: ServiceCommand, actor?: ServiceActor) => {
    const result = await run(command, actor)
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return result.details
  }
  const table = (index: number) => world.tables[index] as `tb_${string}`
  const rowOf = async (tableId: string) => {
    const { rows } = await world.owner.query<{
      tag: string
      is_new: boolean
      is_payment_table: boolean
      code: string | null
    }>(
      'select tag, is_new, is_payment_table, qr_code_hash as code from restro.tables where id = $1',
      [tableId],
    )
    return rows[0]
  }
  const readiness = () =>
    withTenant(world.app, world.tenantId, (tx) => paymentTableFacts(tx, world.venueId))
  const tonightTables = async () => {
    const read = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: user(ownerId),
    })
    if (!read.ok) throw new Error(`Tonight refused: ${read.code}`)
    return read.tonight.tables.map((one) => one.id).sort()
  }
  const pickerTables = async () =>
    (await readPlanEditor(world.app, world.tenantId, world.venueId, '2026-12-06')).tables
      .map((one) => one.id)
      .sort()

  it('refuses a tag on a hand-made venue: its tables have none (D194 §12)', async () => {
    expect(await run({ type: 'table.set_tag', tableId: table(0), tag: 'payment' })).toMatchObject({
      status: 'refused',
      code: 'hand_made_venue',
    })
    expect(await rowOf(table(0))).toMatchObject({ tag: 'guest' })
  })

  it('asks for the password again only whoever holds the permission', async () => {
    const earlier = new Date(Date.now() - 60 * 60_000)
    const commands: ServiceCommand[] = [
      { type: 'table.set_tag', tableId: table(0), tag: 'guest' },
      { type: 'table.mark_payment', tableId: table(0), isPaymentTable: false },
      { type: 'table.link', tableId: table(0), toTableId: table(1) },
      { type: 'tables.remove_gone', tableIds: [table(0)] },
      { type: 'table_code.reissue', tableId: table(0) },
    ]
    for (const command of commands) {
      const said = async (userId: string) => {
        const { result } = await applyService(world.app, command, context(user(userId), earlier), {
          sealPublicKey: publicKey,
        })
        return result.status === 'refused' ? result.code : result.status
      }
      expect(await said(ownerId), command.type).toBe('sign_in_again')
      expect(await said(managerId), command.type).toBe('permission_denied')
    }
  })

  describe('on a POS venue', () => {
    beforeAll(async () => {
      // The venue now serves a till venue whose places are its four tables; tables 1 and 2 are new
      // ones, as the floor reading makes them (Not assigned, New).
      await world.declareCapabilities({})
      await world.owner.query(
        'update restro.barsy_venues set venue_id = $1 where tenant_id = $2 and bid = 1',
        [world.venueId, world.tenantId],
      )
      await world.owner.query(
        `update restro.tables set tag = 'not_assigned', is_new = true where id = any($1)`,
        [[table(0), table(1)]],
      )
    })

    it('tags a table Guest: its first code, the New badge gone, a Log entry; only with the permission', async () => {
      const tableId = table(0)
      expect(
        await run({ type: 'table.set_tag', tableId, tag: 'guest' }, user(managerId)),
      ).toMatchObject({ code: 'permission_denied' })

      expect(await accepted({ type: 'table.set_tag', tableId, tag: 'guest' })).toMatchObject({
        changed: true,
        retired: '',
      })
      const row = await rowOf(tableId)
      expect(row).toMatchObject({ tag: 'guest', is_new: false, is_payment_table: false })
      expect(row?.code).toMatch(/^[0-9a-f]{64}$/)
      const { rows: entries } = await world.owner.query(
        `select retention, reason, details from restro.log_entries
         where table_id = $1 and kind = 'settings.changed'`,
        [tableId],
      )
      expect(entries).toEqual([
        {
          retention: 'record',
          reason: 'table_tag',
          details: { from: 'not_assigned', tag: 'guest' },
        },
      ])
      // The same tag again changes nothing; the code stays.
      expect(await accepted({ type: 'table.set_tag', tableId, tag: 'guest' })).toMatchObject({
        changed: false,
      })
      expect((await rowOf(tableId))?.code).toBe(row?.code)
    })

    it('refuses to take a table out of Guest while it is open for phones; afterwards retires its code', async () => {
      const tableId = table(0)
      const code = (await rowOf(tableId))?.code
      await accepted({ type: 'table.open', tableId })
      expect(await run({ type: 'table.set_tag', tableId, tag: 'not_assigned' })).toMatchObject({
        code: 'table_open',
      })
      expect(await run({ type: 'table.set_tag', tableId, tag: 'payment' })).toMatchObject({
        code: 'table_open',
      })
      await accepted({ type: 'table.close', tableId })

      const left = await accepted({ type: 'table.set_tag', tableId, tag: 'not_assigned' })
      expect(left.changed).toBe(true)
      expect(String(left.retired).split(',')).toContain(code)
      expect(await rowOf(tableId)).toMatchObject({ tag: 'not_assigned', code: null })
    })

    it('opens only a Guest table for phones', async () => {
      expect(await run({ type: 'table.open', tableId: table(0) })).toMatchObject({
        code: 'table_not_assigned',
      })
      const all = await accepted({ type: 'tables.open_all' })
      expect(all).toMatchObject({ opened: 2, skipped: 2, skippedPayment: 0 })
      await accepted({ type: 'tables.close_all' })
    })

    it('counts only Guest tables that are not gone: readiness, Tonight, the table picker', async () => {
      // Tables 3 and 4 are Guest, with no payment table: their queue lacks one.
      expect(await readiness()).toMatchObject({ paymentTables: 0, queuesWithoutOne: 1 })
      expect(await tonightTables()).toEqual([table(2), table(3)].sort())
      expect(await pickerTables()).toEqual([table(2), table(3)].sort())

      // A bar with only Not assigned tables needs no payment table.
      await accepted({ type: 'table.set_tag', tableId: table(3), tag: 'not_assigned' })
      await accepted({ type: 'table.set_tag', tableId: table(2), tag: 'not_assigned' })
      expect(await readiness()).toMatchObject({ paymentTables: 0, queuesWithoutOne: 0 })
      expect(await tonightTables()).toEqual([])
      expect(await pickerTables()).toEqual([])

      // A Payment table serves the queue and is on Tonight, never in the picker.
      await accepted({ type: 'table.set_tag', tableId: table(2), tag: 'guest' })
      expect(await readiness()).toMatchObject({ queuesWithoutOne: 1 })
      await accepted({ type: 'table.set_tag', tableId: table(1), tag: 'payment' })
      expect(await readiness()).toMatchObject({ paymentTables: 1, queuesWithoutOne: 0 })
      expect(await tonightTables()).toEqual([table(1), table(2)].sort())
      expect(await pickerTables()).toEqual([table(2)])

      // Gone from the POS's floor (D195): it keeps its tag and code but counts nowhere.
      const code = (await rowOf(table(2)))?.code
      await world.owner.query(`update restro.places set state = 'missing' where table_id = $1`, [
        table(2),
      ])
      expect(await rowOf(table(2))).toMatchObject({ tag: 'guest', code })
      expect(await readiness()).toMatchObject({ paymentTables: 1, queuesWithoutOne: 0 })
      expect(await tonightTables()).toEqual([table(1)])
      expect(await pickerTables()).toEqual([])
      expect(await run({ type: 'table.open', tableId: table(2) })).toMatchObject({
        code: 'table_vanished',
      })
      // A gone payment table does not serve its queue either.
      await world.owner.query(`update restro.places set state = 'active' where table_id = $1`, [
        table(2),
      ])
      await world.owner.query(`update restro.places set state = 'missing' where table_id = $1`, [
        table(1),
      ])
      expect(await readiness()).toMatchObject({ paymentTables: 0, queuesWithoutOne: 1 })
    })

    // A Payment table is never open for phones, so leaving Payment looks for no open sitting: the
    // sitting would come after the lease and the table in the lock order (#966's LockOrderError).
    it('takes a table out of Payment for Not assigned, with its Log entry', async () => {
      const tableId = table(3)
      await accepted({ type: 'table.set_tag', tableId, tag: 'payment' })
      expect(await accepted({ type: 'table.set_tag', tableId, tag: 'not_assigned' })).toMatchObject(
        { changed: true },
      )
      expect(await rowOf(tableId)).toMatchObject({ tag: 'not_assigned', code: null })
      const { rows: entries } = await world.owner.query(
        `select details from restro.log_entries
          where table_id = $1 and kind = 'settings.changed' and reason = 'table_tag'
          order by seq desc limit 1`,
        [tableId],
      )
      expect(entries).toEqual([{ details: { from: 'payment', tag: 'not_assigned' } }])
    })

    it('takes a table out of Payment for Guest, issuing its code', async () => {
      const tableId = table(3)
      await accepted({ type: 'table.set_tag', tableId, tag: 'payment' })
      expect(await accepted({ type: 'table.set_tag', tableId, tag: 'guest' })).toMatchObject({
        changed: true,
      })
      const row = await rowOf(tableId)
      expect(row).toMatchObject({ tag: 'guest', is_payment_table: false })
      expect(row?.code).toMatch(/^[0-9a-f]{64}$/)
    })

    it('still refuses to take a Guest table out of Guest while it is open for phones', async () => {
      const tableId = table(2)
      const code = (await rowOf(tableId))?.code
      await accepted({ type: 'table.open', tableId })
      for (const tag of ['not_assigned', 'payment'] as const) {
        expect(await run({ type: 'table.set_tag', tableId, tag })).toMatchObject({
          status: 'refused',
          code: 'table_open',
        })
      }
      expect(await rowOf(tableId)).toMatchObject({ tag: 'guest', code })
      await accepted({ type: 'table.close', tableId })
    })

    it('tags a table Guest and Not assigned whatever the venue’s modules, Payment only with Ordering (D155, D194)', async () => {
      const tableId = table(3)
      const switchOrdering = (ordering: boolean) =>
        world.owner.query(
          "update restro.venues set settings = jsonb_set(settings, '{modules}', $2::jsonb) where id = $1",
          [world.venueId, JSON.stringify({ ...MODULES_BEFORE_THE_SWITCH, ordering })],
        )
      await switchOrdering(false)
      try {
        for (const tag of ['not_assigned', 'guest'] as const) {
          expect(await accepted({ type: 'table.set_tag', tableId, tag })).toMatchObject({
            changed: true,
          })
        }
        // As the owner, who holds everything: a code stays, and the table with it.
        const before = await rowOf(tableId)
        expect(before).toMatchObject({ tag: 'guest', code: expect.any(String) })
        expect(await run({ type: 'table.set_tag', tableId, tag: 'payment' })).toMatchObject({
          status: 'refused',
          code: 'module_off',
        })
        expect(await rowOf(tableId)).toEqual(before)
        expect(
          await run({ type: 'table.mark_payment', tableId, isPaymentTable: true }),
        ).toMatchObject({ code: 'module_off' })
      } finally {
        await switchOrdering(true)
      }
    })
  })
})
