// Ordering outside opening hours (#1338; D122 §4) on a real Postgres, as the restro_app role. Phones
// can't order outside the venue's opening hours (before tonight's opening, after tonight's closing,
// on a closed weekday, and at a venue that has opened no weekday), except at a table staff opened
// by hand and confirmed: `table.open`, `table.new_guests` on a closed table and `tables.open_all`
// are refused `outside_hours` until the command says so, and the sitting carries a mark. A marked
// table orders until staff or its bill close it, or the next closing hour comes, whatever the
// service day does meanwhile. Skipped without a database.
//
// `opened_at` is the database's clock, the night's instants here are given: `openedAt` puts the two
// together where the closing hour compares them.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../ordering-settings'
import { hashTableCode } from '../qr'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'
import { guestState } from './guest'
import type { ServiceCommand } from './index'
import type { SendMenu } from './send-menu'
import { shownAt } from './testing'

// Friday and Saturday nights: open 22:00, last orders 04:30, closes 05:30 (Sofia, summer time,
// service day 07:00).
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const NO_HOURS = DEFAULT_ORDERING_SETTINGS.serviceHours
const HOURS: ServiceHours = { ...NO_HOURS, fri: NIGHT, sat: NIGHT }

/** The four moments outside opening hours, and what the question says of each. */
const OUTSIDE = [
  {
    name: 'before tonight’s opening',
    hours: HOURS,
    at: '2026-10-23T12:00:00Z',
    details: { reason: 'later', opensAt: '22:00' },
  },
  {
    name: 'after tonight’s closing',
    hours: HOURS,
    at: '2026-10-24T03:00:00Z',
    details: { reason: 'closed' },
  },
  {
    name: 'on a closed weekday',
    hours: HOURS,
    at: '2026-10-22T20:00:00Z',
    details: { reason: 'closed' },
  },
  {
    name: 'at a venue that has opened no weekday',
    hours: NO_HOURS,
    at: '2026-10-23T20:00:00Z',
    details: { reason: 'none' },
  },
] as const

const FRIDAY = '2026-10-23'
const SATURDAY = '2026-10-24'
/** Friday, in Sofia: 15:00, before the opening. */
const BEFORE_OPENING = '2026-10-23T12:00:00Z'
/** 23:00: open. */
const OPEN = '2026-10-23T20:00:00Z'
/** 05:00 on Saturday: Friday night's last orders passed, not closed yet. */
const AFTER_LAST_ORDERS = '2026-10-24T02:00:00Z'
/** 05:31, the first tick past Friday night's closing. */
const CLOSING_TICK = '2026-10-24T02:31:00Z'
/** 06:00, 06:01 and 06:40: closed, the service day not over yet. */
const AFTER_CLOSING = '2026-10-24T03:00:00Z'
const LATER_TICKS = ['2026-10-24T03:01:00Z', '2026-10-24T03:40:00Z'] as const
/** 07:10 and 15:00 on Saturday: the next service day, before its opening. */
const NEXT_DAY = '2026-10-24T04:10:00Z'
const NEXT_AFTERNOON = '2026-10-24T12:00:00Z'
/** 23:00 on Saturday, and the first tick past that night's closing. */
const NEXT_NIGHT = '2026-10-24T20:00:00Z'
const NEXT_CLOSING_TICK = '2026-10-25T03:31:00Z'

describe.skipIf(!hasDatabase)('outside opening hours (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let tableId: `tb_${string}`
  let code: string
  let codeHash: string
  const beer = newId('nd')
  const menu: SendMenu = {
    currency: 'EUR',
    items: new Map([
      [
        beer,
        { priceMinor: 450, orderable: true, soldOut: false, name: 'Beer', options: new Map() },
      ],
    ]),
  }

  const setHours = async (serviceHours: ServiceHours) => {
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [
        world.venueId,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          locationCheck: false,
          pacePer15Minutes: null,
          serviceHours,
        }),
      ],
    )
  }
  const staff = (iso: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(iso),
    now: new Date(iso),
  })
  const worker = (iso: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
    now: new Date(iso),
  })
  const run = async (command: ServiceCommand, iso: string) =>
    (await applyService(world.app, command, staff(iso))).result
  const tick = async (iso: string) =>
    (await applyService(world.app, { type: 'hours.close_tables' }, worker(iso))).result.details
  const openSittings = async () =>
    (
      await world.owner.query<{ id: string; table_id: string }>(
        `select id, table_id from restro.sittings where venue_id = $1 and ended_at is null`,
        [world.venueId],
      )
    ).rows
  const sittingOf = async (id: string) => {
    const { rows } = await world.owner.query<{
      ended_at: Date | null
      end_reason: string | null
      opened_outside_hours: boolean
    }>('select ended_at, end_reason, opened_outside_hours from restro.sittings where id = $1', [id])
    return rows[0]
  }
  /** Runs a staff command that must go through, and returns what it says. */
  const accept = async (command: ServiceCommand, iso: string) => {
    const result = await run(command, iso)
    expect(result).toMatchObject({ status: 'accepted' })
    return result.details as Record<string, unknown>
  }
  /** The table opened by hand at `iso`, the question answered with yes; its sitting. */
  const openConfirmed = async (iso: string) => {
    const { sittingId } = await accept(
      { type: 'table.open', tableId, confirmedOutsideHours: true },
      iso,
    )
    return openedAt(String(sittingId), iso)
  }
  const openedAt = async (id: string, iso: string) => {
    await world.owner.query('update restro.sittings set opened_at = $2 where id = $1', [id, iso])
    return id
  }
  /** A payment made at this table and already captured, or still held on the card. */
  const pay = async (sittingId: string, serviceDate: string, state: 'held' | 'captured') => {
    const id = newId('py')
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, captured_minor, settled_at, retain_until, currency, provider_kind,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7::text, $8, 1200,
               case when $7::text = 'captured' then 1200 end,
               case when $7::text = 'captured' then now() end,
               case when $7::text = 'captured' then now() + interval '18 months' end,
               'EUR', 'sim', 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        tableId,
        sittingId,
        serviceDate,
        state,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    return id
  }
  const openedLogs = async (sittingId: string) =>
    (
      await world.owner.query<{ details: unknown }>(
        "select details from restro.log_entries where sitting_id = $1 and kind = 'sitting.opened'",
        [sittingId],
      )
    ).rows.map((row) => row.details)
  /** The night as a phone at the table reads it. */
  const nightOnPhone = async (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) })
    try {
      const read = await guestState(world.app, { code, view: 'order' })
      if (!read.ok || read.answer.unchanged) throw new Error('the state was not answered')
      return read.answer.ordering.night
    } finally {
      vi.useRealTimers()
    }
  }
  /** One beer added and sent from a phone at the table's open sitting. */
  const send = async (iso: string) => {
    const sittingId = (await openSittings()).find((row) => row.table_id === tableId)?.id
    if (sittingId === undefined) throw new Error('the table is closed for phones')
    const guest = (): ServiceContext => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'guest',
      actor: { kind: 'guest' },
      jobId: `guest-${randomUUID()}`,
      tableCodeHash: codeHash,
      sittingId,
      consentVersion: 'v1',
      now: new Date(iso),
    })
    const line = { itemId: beer, optionIds: [], qty: 1, note: '' }
    await world.owner.query(`update restro.table_orders set lines = '[]' where table_id = $1`, [
      tableId,
    ])
    const added = await applyService(
      world.app,
      { type: 'order.add', tableId, actionId: randomUUID(), ageMs: 50, ...line },
      guest(),
    )
    expect(added.result.status).toBe('accepted')
    const { result } = await applyService(
      world.app,
      {
        type: 'order.send',
        tableId,
        actionId: randomUUID(),
        ageMs: 50,
        lines: shownAt(menu, [line]),
      },
      guest(),
      { sendMenu: menu },
    )
    // The row's own time is the database's clock: the test's instant, so orders lie apart as sent.
    if (result.status === 'accepted') {
      await world.owner.query('update restro.sent_orders set created_at = $2 where id = $1', [
        result.details.sentOrderId,
        iso,
      ])
    }
    return result
  }

  beforeAll(async () => {
    world = await openServiceWorld('outside-hours', { dayEndsAt: '07:00' })
    ownerId = await world.addUser('owner')
    tableId = world.tables[0] as `tb_${string}`
    await world.declareCapabilities({ notesReachTicket: true, firstItemsOpenBill: true })
    code = `code${randomUUID().replaceAll('-', '')}`
    codeHash = await hashTableCode(code)
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableId, code, codeHash],
    )
  })
  afterAll(async () => {
    await world?.close()
  })
  afterEach(() => vi.useRealTimers())
  beforeEach(async () => {
    await world.owner.query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
        where venue_id = $1 and ended_at is null`,
      [world.venueId],
    )
  })

  describe.each(OUTSIDE)('$name', ({ hours, at, details }) => {
    beforeEach(() => setHours(hours))

    it('refuses Send at a table opened without the mark', async () => {
      await world.openSitting(tableId)
      expect(await send(at)).toMatchObject({ status: 'refused', code: 'ordering_closed' })
    })

    it('asks before it opens one table, Open all or a closed table for new guests', async () => {
      for (const command of [
        { type: 'table.open', tableId },
        { type: 'table.new_guests', tableId },
      ] as const) {
        expect(await run(command, at)).toEqual({
          status: 'refused',
          actionId: null,
          code: 'outside_hours',
          details,
        })
      }
      expect(await run({ type: 'tables.open_all' }, at)).toEqual({
        status: 'refused',
        actionId: null,
        code: 'outside_hours',
        details: { ...details, count: 4 },
      })
      expect(await openSittings()).toEqual([])
    })

    it('opens the table on a yes, marks it, and takes orders from its phones', async () => {
      const sittingId = await openConfirmed(at)
      expect(await sittingOf(sittingId)).toMatchObject({ opened_outside_hours: true })
      expect(await openedLogs(sittingId)).toEqual([{ how: 'one', outsideHours: true }])
      expect(await send(at)).toMatchObject({ status: 'accepted' })
      expect(await nightOnPhone(at)).toEqual({ state: 'open', at: null })
    })

    it('tells the phones of an unmarked table a public reason only', async () => {
      await world.openSitting(tableId)
      const reasons = {
        later: { state: 'opens_later', at: '22:00' },
        closed: { state: at === AFTER_CLOSING ? 'closed' : 'not_open', at: null },
        none: { state: 'not_open', at: null },
      }
      expect(await nightOnPhone(at)).toEqual(reasons[details.reason])
    })

    it('answers a repeated yes with the sitting that is there, once', async () => {
      const yes: ServiceCommand = { type: 'table.open', tableId, confirmedOutsideHours: true }
      const answers = await Promise.all([accept(yes, at), accept(yes, at)])
      expect(answers.map((answer) => answer.opened).sort()).toEqual([false, true])
      const open = await openSittings()
      expect(open).toHaveLength(1)
      expect(await accept(yes, at)).toMatchObject({ opened: false, sittingId: open[0]?.id })
      expect(await openSittings()).toEqual(open)
      expect(await openedLogs(String(open[0]?.id))).toHaveLength(1)
    })

    it('leaves a table already open as it is: no question, and no mark on a yes', async () => {
      const sittingId = await world.openSitting(tableId)
      for (const yes of [{}, { confirmedOutsideHours: true as const }]) {
        expect(await accept({ type: 'table.open', tableId, ...yes }, at)).toMatchObject({
          opened: false,
          sittingId,
        })
      }
      expect(await sittingOf(sittingId)).toMatchObject({ opened_outside_hours: false })
      expect(await send(at)).toMatchObject({ status: 'refused', code: 'ordering_closed' })
    })

    it('opens every closed table on Open all’s yes, marked, and asks nothing with none left', async () => {
      const already = await world.openSitting(tableId)
      expect(await run({ type: 'tables.open_all' }, at)).toMatchObject({
        code: 'outside_hours',
        details: { count: 3 },
      })
      expect(
        await accept({ type: 'tables.open_all', confirmedOutsideHours: true }, at),
      ).toMatchObject({ opened: 3, alreadyOpen: 1 })
      const { rows } = await world.owner.query<{ id: string; opened_outside_hours: boolean }>(
        `select id, opened_outside_hours from restro.sittings
          where venue_id = $1 and ended_at is null`,
        [world.venueId],
      )
      expect(rows).toHaveLength(4)
      expect(rows.filter((row) => !row.opened_outside_hours).map((row) => row.id)).toEqual([
        already,
      ])
      expect(await accept({ type: 'tables.open_all' }, at)).toMatchObject({
        opened: 0,
        alreadyOpen: 4,
      })
    })

    it('hands the mark to new guests at a marked table without a question', async () => {
      const first = await openConfirmed(at)
      const { sittingId } = await accept({ type: 'table.new_guests', tableId }, at)
      expect(sittingId).not.toBe(first)
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: true })
      expect(await send(at)).toMatchObject({ status: 'accepted' })
    })

    it('opens a closed table for new guests on a yes, marked', async () => {
      const { sittingId } = await accept(
        { type: 'table.new_guests', tableId, confirmedOutsideHours: true },
        at,
      )
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: true })
      expect(await send(at)).toMatchObject({ status: 'accepted' })
    })

    it('gives new guests at an open table without the mark none, and asks nothing', async () => {
      await world.openSitting(tableId)
      const { sittingId } = await accept({ type: 'table.new_guests', tableId }, at)
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: false })
      expect(await send(at)).toMatchObject({ status: 'refused', code: 'ordering_closed' })
    })

    it('asks the same of the Undo of a close, and takes the yes with the same token', async () => {
      await openConfirmed(at)
      const closed = await accept({ type: 'table.close', tableId }, at)
      const undo = { entry: Number(closed.undoEntry) }
      expect(await run({ type: 'table.open', tableId, undo }, at)).toMatchObject({
        status: 'refused',
        code: 'outside_hours',
        details,
      })
      expect(await openSittings()).toEqual([])
      const { sittingId } = await accept(
        { type: 'table.open', tableId, undo, confirmedOutsideHours: true },
        at,
      )
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: true })
    })
  })

  describe('while the venue is open', () => {
    beforeEach(() => setHours(HOURS))

    it('opens as always on a yes given to a question the opening overtook: no mark', async () => {
      const { sittingId } = await accept(
        { type: 'table.open', tableId, confirmedOutsideHours: true },
        OPEN,
      )
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: false })
      expect(await openedLogs(String(sittingId))).toEqual([{ how: 'one' }])
      await accept({ type: 'table.close', tableId }, OPEN)
      await accept({ type: 'tables.open_all', confirmedOutsideHours: true }, OPEN)
      const { rows } = await world.owner.query(
        `select 1 from restro.sittings
          where venue_id = $1 and ended_at is null and opened_outside_hours`,
        [world.venueId],
      )
      expect(rows).toEqual([])
    })

    it('asks nothing between last orders and closing, and phones still can’t order', async () => {
      const { sittingId } = await accept({ type: 'table.open', tableId }, AFTER_LAST_ORDERS)
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: false })
      expect(await send(AFTER_LAST_ORDERS)).toMatchObject({ code: 'ordering_closed' })
      expect(await nightOnPhone(AFTER_LAST_ORDERS)).toEqual({ state: 'closed', at: null })
    })

    it('treats a table opened before the opening like any other: last orders, and closing', async () => {
      const sittingId = await openConfirmed(BEFORE_OPENING)
      expect(await send(OPEN)).toMatchObject({ status: 'accepted' })
      expect(await send(AFTER_LAST_ORDERS)).toMatchObject({
        status: 'refused',
        code: 'ordering_closed',
      })
      expect(await nightOnPhone('2026-10-24T01:25:00Z')).toEqual({
        state: 'last_orders',
        at: '04:30',
      })
      await tick(CLOSING_TICK)
      expect(await sittingOf(sittingId)).toMatchObject({ end_reason: 'closing_hour' })
    })

    it('takes the mark off with new guests seated during the hours', async () => {
      await openConfirmed(BEFORE_OPENING)
      const { sittingId } = await accept({ type: 'table.new_guests', tableId }, OPEN)
      expect(await sittingOf(String(sittingId))).toMatchObject({ opened_outside_hours: false })
    })
  })

  describe('a table opened by hand after the closing', () => {
    beforeEach(async () => {
      await setHours(HOURS)
      await world.owner.query('delete from restro.reservation_nights where venue_id = $1', [
        world.venueId,
      ])
      await world.owner.query('delete from restro.service_days where venue_id = $1', [
        world.venueId,
      ])
    })

    it('stays open past the ticks and the service day’s end, until the next closing', async () => {
      // The night's end closes what was open, and the next ticks close a table without the mark.
      const before = await openedAt(await world.openSitting(tableId, FRIDAY), OPEN)
      await tick(CLOSING_TICK)
      expect(await sittingOf(before)).toMatchObject({ end_reason: 'closing_hour' })
      const unmarked = await openedAt(await world.openSitting(tableId, FRIDAY), AFTER_CLOSING)
      await tick(LATER_TICKS[0])
      expect(await sittingOf(unmarked)).toMatchObject({ end_reason: 'closing_hour' })

      const marked = await openConfirmed(AFTER_CLOSING)
      for (const at of [...LATER_TICKS, NEXT_DAY, NEXT_AFTERNOON]) {
        await tick(at)
        expect(await sittingOf(marked), at).toMatchObject({ ended_at: null })
        expect(await send(at), at).toMatchObject({ status: 'accepted' })
      }
      await tick(NEXT_NIGHT)
      expect(await sittingOf(marked)).toMatchObject({ ended_at: null })
      await tick(NEXT_CLOSING_TICK)
      expect(await sittingOf(marked)).toMatchObject({ end_reason: 'closing_hour' })
    })

    it('is spared by the first tick past the closing too', async () => {
      const marked = await openConfirmed('2026-10-24T02:30:10Z')
      await tick(CLOSING_TICK)
      expect(await sittingOf(marked)).toMatchObject({ ended_at: null })
    })

    it.each(['held', 'captured'] as const)(
      'stays open with a %s payment of the ended service day on it',
      async (state) => {
        await tick(CLOSING_TICK)
        const marked = await openConfirmed(AFTER_CLOSING)
        await pay(marked, FRIDAY, state)
        for (const at of [...LATER_TICKS, NEXT_DAY, NEXT_AFTERNOON]) {
          await tick(at)
          expect(await sittingOf(marked), at).toMatchObject({ ended_at: null })
        }
        await world.owner.query(
          `update restro.payments set state = 'captured', captured_minor = 1200, settled_at = now(),
                  retain_until = now() + interval '18 months'
            where sitting_id = $1 and settled_at is null`,
          [marked],
        )
        await tick(NEXT_CLOSING_TICK)
        expect(await sittingOf(marked)).toMatchObject({ end_reason: 'closing_hour' })
      },
    )

    it('stays open at a venue with no closing hour until staff close it', async () => {
      await setHours(NO_HOURS)
      const marked = await openConfirmed(AFTER_CLOSING)
      await pay(marked, FRIDAY, 'captured')
      for (const at of [NEXT_DAY, NEXT_NIGHT, NEXT_CLOSING_TICK, '2026-11-20T12:00:00Z']) {
        await tick(at)
        expect(await sittingOf(marked), at).toMatchObject({ ended_at: null })
      }
      await accept({ type: 'table.close', tableId }, NEXT_CLOSING_TICK)
      expect(await sittingOf(marked)).toMatchObject({ end_reason: 'staff_closed' })
    })

    it('is closed by a person who ends the night early, like every open table', async () => {
      const marked = await openConfirmed(BEFORE_OPENING)
      await accept({ type: 'night.end' }, BEFORE_OPENING)
      expect((await sittingOf(marked))?.ended_at).not.toBeNull()
    })

    it('counts what it takes after the night’s end in that day’s totals, and the rest in the next', async () => {
      await world.owner.query('delete from restro.payments where venue_id = $1', [world.venueId])
      const totals = async (serviceDate: string, iso: string) => {
        const { result } = await applyService(
          world.app,
          { type: 'service_day.close', serviceDate },
          worker(iso),
        )
        expect(result).toMatchObject({ status: 'accepted' })
        const { rows } = await world.owner.query<{ totals: Record<string, number> }>(
          'select totals from restro.service_days where venue_id = $1 and service_date = $2',
          [world.venueId, serviceDate],
        )
        return rows[0]?.totals
      }
      const added = async (sentOrderId: unknown) =>
        world.owner.query("update restro.sent_orders set state = 'added' where id = $1", [
          sentOrderId,
        ])
      // Only this test's orders: the tests above sent theirs on the same service days.
      await world.owner.query(
        `update restro.sent_orders set service_date = '2026-01-01', state = 'added'
          where venue_id = $1`,
        [world.venueId],
      )
      await tick(CLOSING_TICK)
      const marked = await openConfirmed(AFTER_CLOSING)

      // 06:40, after the night's record was stored, and 07:10, in the next service day.
      const first = await send(LATER_TICKS[1])
      await pay(marked, FRIDAY, 'captured')
      const second = await send(NEXT_DAY)
      const third = await send(NEXT_AFTERNOON)
      for (const sent of [first, second, third]) {
        expect(sent).toMatchObject({ status: 'accepted' })
        await added((sent.details as Record<string, unknown>).sentOrderId)
      }
      await pay(marked, SATURDAY, 'captured')
      await pay(marked, SATURDAY, 'captured')

      expect(await totals(FRIDAY, NEXT_DAY)).toMatchObject({
        sentOrders: 1,
        addedMinor: 450,
        payments: 1,
        capturedMinor: 1200,
      })
      expect(await sittingOf(marked)).toMatchObject({ ended_at: null })
      expect(await totals(SATURDAY, '2026-10-25T06:00:00Z')).toMatchObject({
        sentOrders: 2,
        addedMinor: 900,
        payments: 2,
        capturedMinor: 2400,
      })
    })
  })
})
