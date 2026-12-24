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

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../ordering-settings'
import { hashTableCode } from '../qr'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'
import type { ServiceCommand } from './index'
import type { SendMenu } from './send-menu'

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

/** Friday 23:00 in Sofia: open. */
const OPEN = '2026-10-23T20:00:00Z'
/** Friday night's last orders passed, not closed yet: 05:00 in Sofia. */
const AFTER_LAST_ORDERS = '2026-10-24T02:00:00Z'

describe.skipIf(!hasDatabase)('outside opening hours (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let tableId: `tb_${string}`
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
    const { rows } = await world.owner.query<{ ended_at: Date | null; end_reason: string | null }>(
      'select ended_at, end_reason from restro.sittings where id = $1',
      [id],
    )
    return rows[0]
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
    return (
      await applyService(
        world.app,
        { type: 'order.send', tableId, actionId: randomUUID(), ageMs: 50, lines: [line] },
        guest(),
        { sendMenu: menu },
      )
    ).result
  }

  beforeAll(async () => {
    world = await openServiceWorld('outside-hours')
    ownerId = await world.addUser('owner')
    tableId = world.tables[0] as `tb_${string}`
    await world.declareCapabilities({ notesReachTicket: true, firstItemsOpenBill: true })
    const code = `code${randomUUID().replaceAll('-', '')}`
    codeHash = await hashTableCode(code)
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableId, code, codeHash],
    )
  })
  afterAll(async () => {
    await world?.close()
  })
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
  })
})

void OPEN
void AFTER_LAST_ORDERS
void createHash
