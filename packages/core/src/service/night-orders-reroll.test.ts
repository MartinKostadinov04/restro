// A late answer to an Unconfirmed sent order of a closed night re-writes that night's order numbers
// (#659; D144) on a real Postgres, as the restro_app role: Found on the bill adds the order to the
// totals and `night_items`, Not on the bill moves it from unconfirmed to not sent and leaves the
// items, the keys of other sources stay as stored, a repeat answer changes nothing, and the app role
// can UPDATE `night_items` and still not DELETE. (A reservation edit of a past night leaves order
// keys alone: `reservation-counts.test.ts` seeds `addedMinor` and sees it kept.) Skipped without a
// database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import { applyService } from './index'
import { SENT_ORDER_TOTAL_KEYS } from './night-orders-reroll'
import { serviceDayTotals } from './service-day-close'

const bottle = newId('nd')
const shot = newId('nd')

function line(itemId: string, qty: number, unitMinor: number) {
  return { id: newId('ol'), itemId, optionIds: [], qty, unitMinor, name: 'Item', optionNames: [] }
}

describe.skipIf(!hasDatabase)('a late answer on a closed night (as restro_app)', () => {
  let world: ServiceWorld
  let userId: string
  let used = 0

  beforeAll(async () => {
    world = await openServiceWorld('night-reroll')
    userId = await world.addUser('member')
    await world.addStaff(['alerts.answer'], userId)
  })
  afterAll(async () => {
    await world?.close()
  })

  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `reroll-${randomUUID()}`,
  })
  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    via: 'tonight',
    actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
  })
  const answer = async (sentOrderId: string, value: 'found' | 'not_found') =>
    (
      await applyService(
        world.app,
        { type: 'sent_order.answer', sentOrderId, answer: value },
        staff(),
      )
    ).result
  const totals = async (day: string) =>
    (
      await world.owner.query<{ totals: Record<string, number> }>(
        'select totals from restro.service_days where venue_id = $1 and service_date = $2',
        [world.venueId, day],
      )
    ).rows[0]?.totals as Record<string, number>
  const items = async (day: string) =>
    (
      await world.owner.query<{ item_id: string; quantity: number; amount_minor: number }>(
        `select item_id, quantity, amount_minor::int as amount_minor
           from restro.night_items where venue_id = $1 and service_date = $2 order by item_id`,
        [world.venueId, day],
      )
    ).rows

  /** A sent order of `day` in `state` with `lines` and `total`, on its own table, sitting ended. */
  async function order(day: string, state: string, lines: unknown[], total: number) {
    used += 1
    const tableId = world.tables[used % world.tables.length] as string
    const sittingId = await world.openSitting(tableId, day)
    await world.owner.query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1`,
      [sittingId],
    )
    const id = await world.addSentOrder({
      tableId,
      sittingId,
      actionId: randomUUID(),
      reference: `R${used.toString(36).toUpperCase()}Z`,
      serviceDate: day,
    })
    await world.owner.query(
      `update restro.sent_orders set state = $2, lines = $3::jsonb, total_minor = $4 where id = $1`,
      [id, state, JSON.stringify(lines), total],
    )
    await world.owner.query(
      `insert into restro.table_orders
         (id, tenant_id, venue_id, table_id, sitting_id, lines, source, actor, job_id)
       values ($1, $2, $3, $4, $5, '[]'::jsonb, 'guest', 'guest', 'test-seed')`,
      [`to_${newId('so').slice(3)}`, world.tenantId, world.venueId, tableId, sittingId],
    )
    return id
  }

  /** A night closed with one added order (bottle) and one Unconfirmed (bottle, shots). */
  async function closedNight(day: string) {
    await order(day, 'added', [line(bottle, 1, 9000)], 9000)
    const unconfirmed = await order(
      day,
      'unconfirmed',
      [line(bottle, 2, 9000), line(shot, 3, 400)],
      19200,
    )
    const closed = (
      await applyService(world.app, { type: 'service_day.close', serviceDate: day }, worker())
    ).result
    expect(closed).toMatchObject({ status: 'accepted', details: { changed: true } })
    return unconfirmed
  }

  it('Found on the bill adds the order to the totals and the items', async () => {
    const day = '2026-04-01'
    const unconfirmed = await closedNight(day)
    expect(await totals(day)).toMatchObject({
      sentOrders: 2,
      sentOrdersAdded: 1,
      sentOrdersUnconfirmed: 1,
      addedMinor: 9000,
    })
    expect(await items(day)).toEqual([{ item_id: bottle, quantity: 1, amount_minor: 9000 }])

    expect(await answer(unconfirmed, 'found')).toMatchObject({
      status: 'accepted',
      details: { changed: true },
    })
    expect(await totals(day)).toMatchObject({
      sentOrders: 2,
      sentOrdersAdded: 2,
      sentOrdersNotSent: 0,
      sentOrdersUnconfirmed: 0,
      addedMinor: 28200,
    })
    // The five keys are the ones the close's own count gives for the same rows.
    const counted = await withTenant(world.app, world.tenantId, (tx) =>
      serviceDayTotals(tx, world.venueId, day),
    )
    expect(await totals(day)).toMatchObject(
      Object.fromEntries(SENT_ORDER_TOTAL_KEYS.map((key) => [key, counted[key]])),
    )
    const rows = await items(day)
    expect(rows.find((row) => row.item_id === bottle)).toMatchObject({
      quantity: 3,
      amount_minor: 27000,
    })
    expect(rows.find((row) => row.item_id === shot)).toMatchObject({
      quantity: 3,
      amount_minor: 1200,
    })

    // The same answer again changes nothing.
    const before = { totals: await totals(day), items: await items(day) }
    expect(await answer(unconfirmed, 'found')).toMatchObject({
      status: 'accepted',
      details: { changed: false },
    })
    expect({ totals: await totals(day), items: await items(day) }).toEqual(before)
  })

  it('Not on the bill moves unconfirmed to not sent and leaves the items', async () => {
    const day = '2026-04-02'
    const unconfirmed = await closedNight(day)
    const itemsBefore = await items(day)
    expect(await answer(unconfirmed, 'not_found')).toMatchObject({
      status: 'accepted',
      details: { changed: true },
    })
    expect(await totals(day)).toMatchObject({
      sentOrders: 2,
      sentOrdersAdded: 1,
      sentOrdersNotSent: 1,
      sentOrdersUnconfirmed: 0,
      addedMinor: 9000,
    })
    expect(await items(day)).toEqual(itemsBefore)
  })

  it('keeps the keys whose source is not the sent orders as stored', async () => {
    const day = '2026-04-03'
    const unconfirmed = await closedNight(day)
    // Stand-ins for numbers counted from rows that may since have expired.
    await world.owner.query(
      `update restro.service_days
          set totals = totals || '{"sittings": 77, "alerts": 99, "payments": 5, "menusOpened": 123,
                                   "posAnswerSeconds": 8, "resBookings": 4}'::jsonb
        where venue_id = $1 and service_date = $2`,
      [world.venueId, day],
    )
    await answer(unconfirmed, 'found')
    expect(await totals(day)).toMatchObject({
      sittings: 77,
      alerts: 99,
      payments: 5,
      menusOpened: 123,
      posAnswerSeconds: 8,
      resBookings: 4,
      sentOrdersAdded: 2,
    })
  })

  it('writes nothing for a night that is not closed yet', async () => {
    const day = '2026-04-04'
    const id = await order(day, 'unconfirmed', [line(bottle, 1, 100)], 100)
    expect(await answer(id, 'found')).toMatchObject({ status: 'accepted' })
    expect(await totals(day)).toBeUndefined()
    expect(await items(day)).toEqual([])
  })

  it('lets the app role update night_items but not delete from it', async () => {
    const { rows } = await world.owner.query<{ update: boolean; delete: boolean }>(
      `select has_table_privilege('restro_app', 'restro.night_items', 'UPDATE') as "update",
              has_table_privilege('restro_app', 'restro.night_items', 'DELETE') as "delete"`,
    )
    expect(rows[0]).toEqual({ update: true, delete: false })
  })
})
