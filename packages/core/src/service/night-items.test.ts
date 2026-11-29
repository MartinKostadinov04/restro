// What each item sold on a night (#359; D144 part 2) on a real Postgres, as the restro_app role:
// the close writes one row per item from the `added` sent orders only, sums quantities and minor
// units (options are in the stored unit price, never counted), counts an item once per order, writes
// nothing a second time, and the table is the tenant's alone and the app role can neither update nor
// delete it. The aggregation itself is pure and runs without a database. Skipped without one.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import { applyService } from './index'
import { soldItems } from './night-items'

const DAY = '2026-03-10'
const OTHER_DAY = '2026-03-11'

const bottle = newId('nd')
const shot = newId('nd')
const cola = newId('nd')
const sold = newId('nd')

function line(itemId: string, qty: number, unitMinor: number, optionIds: string[] = []) {
  return {
    id: newId('ol'),
    itemId,
    optionIds,
    qty,
    unitMinor,
    name: 'An item',
    optionNames: optionIds.map(() => 'An option'),
  }
}

describe('adding up what a night sold', () => {
  it('counts the item, not its options, and an item once per order', () => {
    const result = soldItems([
      { lines: [line(bottle, 1, 9000, [cola]), line(bottle, 2, 8500)] },
      { lines: [line(bottle, 1, 8500), line(shot, 3, 400)] },
    ])
    expect(result.get(bottle)).toEqual({
      quantity: 4,
      amountMinor: 9000 + 17000 + 8500,
      sentOrders: 2,
    })
    expect(result.get(shot)).toEqual({ quantity: 3, amountMinor: 1200, sentOrders: 1 })
    expect(result.has(cola)).toBe(false)
  })

  it('drops a line that fails its schema and gives nothing for no lines', () => {
    expect(soldItems([{ lines: [{ n: 1 }] }, { lines: null }]).size).toBe(0)
  })
})

describe.skipIf(!hasDatabase)('the night items the close writes (as the restro_app role)', () => {
  let world: ServiceWorld
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `night-items-test-${randomUUID()}`,
  })
  const close = async (day: string) =>
    (await applyService(world.app, { type: 'service_day.close', serviceDate: day }, worker()))
      .result
  const items = async (day: string) =>
    (
      await world.owner.query(
        `select item_id, quantity, amount_minor::int as amount_minor, sent_orders, source, actor
           from restro.night_items where venue_id = $1 and service_date = $2 order by item_id`,
        [world.venueId, day],
      )
    ).rows as {
      item_id: string
      quantity: number
      amount_minor: number
      sent_orders: number
      source: string
      actor: string
    }[]

  let reference = 0
  /** A sent order of the day in `state`, holding `lines`. */
  async function order(day: string, state: string, lines: unknown[]): Promise<void> {
    reference += 1
    const table = world.tables[0] as string
    const sittingId = await world.openSitting(table, day)
    await world.owner.query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1`,
      [sittingId],
    )
    const id = await world.addSentOrder({
      tableId: table,
      sittingId,
      actionId: randomUUID(),
      reference: `N${String.fromCharCode(64 + reference)}Z`,
      serviceDate: day,
    })
    await world.owner.query(
      `update restro.sent_orders set state = $2, lines = $3::jsonb, settled_at = now() where id = $1`,
      [id, state, JSON.stringify(lines)],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('night-items')
    // Added: two bottles (one with an option, the unit price has it), then a bottle and shots.
    await order(DAY, 'added', [line(bottle, 1, 9000, [cola]), line(bottle, 2, 8500)])
    await order(DAY, 'added', [line(bottle, 1, 8500), line(shot, 3, 400)])
    // Never reached the bill: sold nothing, whatever its state.
    await order(DAY, 'not_sent', [line(sold, 5, 100)])
    await order(DAY, 'unconfirmed', [line(sold, 1, 100)])
    await order(DAY, 'awaiting_approval', [line(sold, 1, 100)])
    // A day with nothing added writes no rows.
    await order(OTHER_DAY, 'not_sent', [line(sold, 1, 100)])
  })

  afterAll(async () => {
    await world?.close()
  })

  it('writes one row per item from the added orders only, with the sums', async () => {
    expect(await close(DAY)).toMatchObject({ status: 'accepted', details: { changed: true } })
    const rows = await items(DAY)
    expect(rows.map((row) => row.item_id).sort()).toEqual([bottle, shot].sort())
    expect(rows.find((row) => row.item_id === bottle)).toMatchObject({
      quantity: 4,
      amount_minor: 9000 + 17000 + 8500,
      sent_orders: 2,
      source: 'worker',
      actor: 'system',
    })
    expect(rows.find((row) => row.item_id === shot)).toMatchObject({
      quantity: 3,
      amount_minor: 1200,
      sent_orders: 1,
    })
  })

  it('writes nothing for a night where nothing reached a bill', async () => {
    expect(await close(OTHER_DAY)).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await items(OTHER_DAY)).toEqual([])
  })

  it('changes nothing when the same day is closed again', async () => {
    const before = await items(DAY)
    expect(await close(DAY)).toMatchObject({ status: 'accepted', details: { changed: false } })
    expect(await items(DAY)).toEqual(before)
  })

  it('is the tenant’s alone', async () => {
    const elsewhere = await openServiceWorld('night-items-other')
    try {
      const own = await withTenant(world.app, world.tenantId, (tx) =>
        tx.execute(sql`select 1 from restro.night_items`),
      )
      expect(own.rows.length).toBeGreaterThan(0)
      const other = await withTenant(elsewhere.app, elsewhere.tenantId, (tx) =>
        tx.execute(sql`select 1 from restro.night_items`),
      )
      expect(other.rows).toEqual([])
    } finally {
      await elsewhere.close()
    }
  })

  it('cannot be updated or deleted by the app role', async () => {
    for (const statement of [
      `update restro.night_items set quantity = quantity + 1`,
      `delete from restro.night_items`,
    ]) {
      await expect(
        withTenant(world.app, world.tenantId, (tx) => tx.execute(sql.raw(statement))),
      ).rejects.toThrow()
    }
    expect((await items(DAY)).length).toBe(2)
  })
})
