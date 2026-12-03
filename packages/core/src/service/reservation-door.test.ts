// The door's medians, blocks and prepayments in the night's totals (#360; D144 §3) on a real
// Postgres, as the restro_app role: every count and median of a night of bookings, walk-ins, blocks
// and every end state; the night's sweep marking the parties it ended (and Put back and its Undo
// moving the mark); a re-roll after a past-night edit changing the door's keys and leaving the
// order and funnel keys alone; a night with nothing at the door; and the money key reaching only
// `night.view_full`. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import { applyService } from './index'
import { readNight } from './night-read'
import { noShowRatePercent, storedReservationCounts } from './reservation-counts'

const NIGHT = '2026-02-10'
const EMPTY_NIGHT = '2026-02-11'
const PAID_ANOTHER_WAY_NIGHT = '2026-02-12'
const DAY_MS = 86_400_000

interface Row {
  readonly kind: 'booking' | 'walk_in' | 'block'
  readonly status: string
  readonly size: number | null
  /** Clock times of NIGHT in UTC, `HH:MM`; `+1` after the time puts it on the next day. */
  readonly starts: string
  /** How long before `starts` the row was made, in days (a walk-in: 0, made at its hour). */
  readonly madeDaysBefore?: number
  /** A walk-in is made at this time instead. */
  readonly made?: string
  readonly seated?: string
  readonly ended?: string
  readonly endedByNight?: boolean
  readonly prepay?: { readonly state: string; readonly minor?: number; readonly method?: string }
  readonly deleted?: boolean
}

function at(night: string, time: string): Date {
  const [clock = '00:00', next] = time.split('+')
  return new Date(Date.parse(`${night}T${clock}:00Z`) + (next === undefined ? 0 : DAY_MS))
}

async function seed(world: ServiceWorld, night: string, row: Row): Promise<string> {
  const id = newId('rv')
  const starts = at(night, row.starts)
  const made =
    row.made !== undefined
      ? at(night, row.made)
      : new Date(starts.getTime() - (row.madeDaysBefore ?? 0) * DAY_MS)
  await world.owner.query(
    `insert into restro.reservations
       (id, tenant_id, venue_id, service_date, starts_at, created_at, kind, status, party_size,
        party_label, seated_at, ended_at, ended_by_night, prepay_state, prepay_minor,
        prepay_currency, prepay_method, deleted_at, queue_key, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $18,
             case when $17 then now() end, case when $8 = 'waiting' then 'a0' end,
             'staff', 'system', 'test-seed')`,
    [
      id,
      world.tenantId,
      world.venueId,
      night,
      starts,
      made,
      row.kind,
      row.status,
      row.size,
      row.kind === 'block' ? null : 'Party',
      row.seated === undefined ? null : at(night, row.seated),
      row.ended === undefined ? null : at(night, row.ended),
      row.endedByNight ?? false,
      row.prepay?.state ?? 'none',
      row.prepay?.minor ?? null,
      row.prepay?.minor === undefined ? null : 'EUR',
      row.deleted ?? false,
      row.prepay?.method ?? null,
    ],
  )
  return id
}

async function seedSettings(world: ServiceWorld) {
  await world.owner.query(
    `insert into restro.reservation_settings
       (tenant_id, venue_id, turn_minutes, edit_past_nights, source, actor, job_id)
     values ($1, $2, 90, true, 'staff', 'system', 'test-seed')
     on conflict (tenant_id, venue_id) do update set edit_past_nights = true`,
    [world.tenantId, world.venueId],
  )
}

describe.skipIf(!hasDatabase)('the door in the night’s totals (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let viewerId: string
  let fullId: string
  const ids: Record<string, string> = {}

  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `door-${randomUUID()}`,
  })
  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const close = async (day: string) => {
    const { result } = await applyService(
      world.app,
      { type: 'service_day.close', serviceDate: day },
      worker(),
    )
    if (result.status !== 'accepted') throw new Error(`close: ${result.code}`)
  }
  const totalsOf = async (day: string) =>
    (
      await world.owner.query<{ totals: Record<string, number | null> }>(
        'select totals from restro.service_days where venue_id = $1 and service_date = $2',
        [world.venueId, day],
      )
    ).rows[0]?.totals ?? {}
  const readAs = async (userId: string, day: string) => {
    const result = await readNight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
      day,
    })
    if (!result.ok) throw new Error(result.code)
    return result.night
  }

  beforeAll(async () => {
    world = await openServiceWorld('door-extra')
    ownerId = await world.addUser('owner')
    viewerId = await world.addUser('member')
    await world.addStaff(['night.view'], viewerId)
    fullId = await world.addUser('member')
    await world.addStaff(['night.view_full'], fullId)
    await seedSettings(world)

    // Bookings that arrived and finished: the late is 600, -600 (early), 1200 and 0 seconds.
    ids.b1 = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'finished',
      size: 4,
      starts: '20:00',
      madeDaysBefore: 1,
      seated: '20:10',
      ended: '21:10',
      prepay: { state: 'taken', minor: 5000 },
    })
    ids.b2 = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'finished',
      size: 6,
      starts: '21:00',
      madeDaysBefore: 3,
      seated: '20:50',
      ended: '22:50',
      prepay: { state: 'taken', minor: 2500 },
    })
    ids.b3 = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'finished',
      size: 2,
      starts: '22:00',
      madeDaysBefore: 2,
      seated: '22:20',
      ended: '23:50',
    })
    // The night's sweep finished this one at 03:00: it is no measure of how long it sat.
    ids.b4 = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'finished',
      size: 3,
      starts: '20:00',
      madeDaysBefore: 1,
      seated: '20:00',
      ended: '03:00+1',
      endedByNight: true,
    })
    // Cancelled two hours before its hour; a no-show whose prepayment was let go.
    ids.cancelled = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'cancelled',
      size: 2,
      starts: '21:00',
      madeDaysBefore: 2,
      ended: '19:00',
      prepay: { state: 'released' },
    })
    ids.noShow = await seed(world, NIGHT, {
      kind: 'booking',
      status: 'no_show',
      size: 5,
      starts: '22:00',
      madeDaysBefore: 1,
      ended: '03:00+1',
      endedByNight: true,
    })
    // Walk-ins: one never seated, two seated after 30 and 10 minutes, sat 1 h and 2 h.
    await seed(world, NIGHT, {
      kind: 'walk_in',
      status: 'not_seated',
      size: 5,
      starts: '20:30',
      made: '20:30',
      ended: '03:00+1',
      endedByNight: true,
    })
    await seed(world, NIGHT, {
      kind: 'walk_in',
      status: 'finished',
      size: 2,
      starts: '20:00',
      made: '20:00',
      seated: '20:30',
      ended: '21:30',
    })
    await seed(world, NIGHT, {
      kind: 'walk_in',
      status: 'finished',
      size: 3,
      starts: '21:00',
      made: '21:00',
      seated: '21:10',
      ended: '23:10',
    })
    // Two blocks (no party size), one row taken out of the book.
    await seed(world, NIGHT, { kind: 'block', status: 'reserved', size: null, starts: '20:00' })
    await seed(world, NIGHT, { kind: 'block', status: 'reserved', size: null, starts: '21:00' })
    await seed(world, NIGHT, {
      kind: 'booking',
      status: 'no_show',
      size: 9,
      starts: '20:00',
      madeDaysBefore: 9,
      ended: '03:00+1',
      deleted: true,
    })
  })
  afterAll(async () => {
    await world?.close()
  })

  it('writes every count and median of a night at the close, each by D144’s definition', async () => {
    await close(NIGHT)
    const totals = await totalsOf(NIGHT)
    expect(totals).toMatchObject({
      // The cancelled booking is in Cancelled alone (#786).
      resBookings: 5,
      resWalkIns: 3,
      resBlocks: 2,
      // B1-B4 and the two seated walk-ins; blocks are never counted.
      resArrived: 6,
      resBookingsArrived: 4,
      resNoShows: 1,
      resCancelled: 1,
      resNotSeated: 1,
      // Booked: every booking but the cancelled one (4+6+2+3+5); seated: those that arrived,
      // blocks out of both.
      resCoversBooked: 20,
      resCoversSeated: 20,
      // Asked: the two taken and the one let go; taken: two, 7500 minor units.
      resPrepayAsked: 3,
      resPrepayTaken: 2,
      resPrepayMinor: 7500,
      // Sat: 3600, 7200, 5400, 3600, 7200 (the night-ended B4 is out: with it the median is 6300).
      resSatSeconds: 5400,
      // Late of bookings: -600, 0, 600, 1200; the early party gives a negative.
      resLateSeconds: 300,
      // Walk-ins waited 1800 and 600 (the one never seated has nothing to measure).
      resWaitedSeconds: 1200,
      // Made ahead: 1, 3, 2, 1, 2, 1 days.
      resBookedAheadSeconds: 129_600,
      resCancelLeadSeconds: 7200,
    })
    // 1 no-show of (1 + 4 bookings that arrived): the walk-ins and the Not seated are out of both.
    expect(noShowRatePercent(storedReservationCounts(totals) as never)).toBe(20)
  })

  it('counts a day with nothing at the door as zeros and null medians', async () => {
    await close(EMPTY_NIGHT)
    expect(await totalsOf(EMPTY_NIGHT)).toMatchObject({
      resBookings: 0,
      resWalkIns: 0,
      resBlocks: 0,
      resArrived: 0,
      resNoShows: 0,
      resCoversBooked: 0,
      resCoversSeated: 0,
      resPrepayAsked: 0,
      resPrepayTaken: 0,
      resPrepayMinor: 0,
      resSatSeconds: null,
      resLateSeconds: null,
      resWaitedSeconds: null,
      resBookedAheadSeconds: null,
      resCancelLeadSeconds: null,
    })
  })

  it('counts money put on the record another way (#583) as asked and taken', async () => {
    const booking = { kind: 'booking', status: 'no_show', size: 2, starts: '21:00' } as const
    // Cash and card at the door set the state back to `none`; a link only asked still counts asked.
    await seed(world, PAID_ANOTHER_WAY_NIGHT, {
      ...booking,
      prepay: { state: 'none', minor: 3000, method: 'cash' },
    })
    await seed(world, PAID_ANOTHER_WAY_NIGHT, {
      ...booking,
      prepay: { state: 'none', minor: 2000, method: 'card' },
    })
    await seed(world, PAID_ANOTHER_WAY_NIGHT, {
      ...booking,
      prepay: { state: 'asked', minor: 1000 },
    })
    await close(PAID_ANOTHER_WAY_NIGHT)
    expect(await totalsOf(PAID_ANOTHER_WAY_NIGHT)).toMatchObject({
      resPrepayAsked: 3,
      resPrepayTaken: 2,
      resPrepayMinor: 5000,
    })
  })

  it('hands the prepayment’s money to night.view_full alone, the rest to night.view', async () => {
    const lean = (await readAs(viewerId, NIGHT)).reservations
    expect(lean?.door.resPrepayMinor).toBeNull()
    expect(lean?.door).toMatchObject({ resBlocks: 2, resPrepayAsked: 3, resSatSeconds: 5400 })
    const full = (await readAs(fullId, NIGHT)).reservations
    expect(full?.door.resPrepayMinor).toBe(7500)
    // A median with nothing to measure reads null, and so does a count zero read as itself.
    expect((await readAs(fullId, EMPTY_NIGHT)).reservations?.door).toMatchObject({
      resSatSeconds: null,
      resBlocks: 0,
    })
  })

  it('re-rolls the door whole after a past-night edit and leaves order and funnel keys alone', async () => {
    await world.owner.query(
      `update restro.service_days
          set totals = totals || '{"sittings": 11, "addedMinor": 4200, "posAnswerSeconds": 77,
                                   "languageChosen": {"bg": 3}}'::jsonb
        where venue_id = $1 and service_date = $2`,
      [world.venueId, NIGHT],
    )
    const before = await totalsOf(NIGHT)
    // The first prepaid booking is taken out of the book: the prepayment money, the sat median
    // and the blocks-free counts change; the order and funnel numbers stay as they were.
    const { result } = await applyService(
      world.app,
      { type: 'reservation.delete', reservationId: ids.b1 as never },
      staff(),
    )
    if (result.status !== 'accepted') throw new Error(result.code)
    const after = await totalsOf(NIGHT)
    expect(after).toMatchObject({
      sittings: 11,
      addedMinor: 4200,
      posAnswerSeconds: 77,
      languageChosen: { bg: 3 },
      resBookings: 4,
      resPrepayTaken: 1,
      resPrepayMinor: 2500,
      // Sat is now 7200, 5400, 3600, 7200; late 0, 1200, -600.
      resSatSeconds: 6300,
      resLateSeconds: 0,
    })
    expect(before.resPrepayMinor).toBe(7500)
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
  })

  it('reads a night closed before the door keys existed as unknown, never 0', async () => {
    await world.owner.query(
      `update restro.service_days
          set totals = totals - 'resBlocks' - 'resPrepayAsked' - 'resPrepayTaken'
                              - 'resPrepayMinor' - 'resSatSeconds' - 'resLateSeconds'
                              - 'resWaitedSeconds' - 'resBookedAheadSeconds'
                              - 'resCancelLeadSeconds'
        where venue_id = $1 and service_date = $2`,
      [world.venueId, NIGHT],
    )
    const night = await readAs(fullId, NIGHT)
    expect(night.reservations?.door).toEqual({
      resBlocks: null,
      resPrepayAsked: null,
      resPrepayTaken: null,
      resPrepayMinor: null,
      resSatSeconds: null,
      resLateSeconds: null,
      resWaitedSeconds: null,
      resBookedAheadSeconds: null,
      resCancelLeadSeconds: null,
    })
    // The nine it did write still read as they were.
    expect(night.reservations?.resBookings).toBe(4)
  })

  describe('the sweep’s mark on the parties it ends', () => {
    const SWEPT = '2026-02-12'
    const statusRow = async (id: string) =>
      (
        await world.owner.query<{ status: string; ended_by_night: boolean }>(
          'select status, ended_by_night from restro.reservations where id = $1',
          [id],
        )
      ).rows[0]
    const run = async (type: 'reservation.put_back' | 'reservation.undo_put_back', id: string) => {
      const { result } = await applyService(
        world.app,
        { type, reservationId: id as never },
        staff(),
      )
      if (result.status !== 'accepted') throw new Error(`${type}: ${result.code}`)
    }

    it('sets it with the status the sweep gives, clears it on Put back and sets it on the Undo', async () => {
      const reserved = await seed(world, SWEPT, {
        kind: 'booking',
        status: 'reserved',
        size: 4,
        starts: '20:00',
        madeDaysBefore: 1,
      })
      const seated = await seed(world, SWEPT, {
        kind: 'booking',
        status: 'seated',
        size: 2,
        starts: '21:00',
        madeDaysBefore: 1,
        seated: '21:00',
      })
      const finishedByHand = await seed(world, SWEPT, {
        kind: 'booking',
        status: 'finished',
        size: 2,
        starts: '19:00',
        madeDaysBefore: 1,
        seated: '19:00',
        ended: '20:00',
      })
      const { result } = await applyService(
        world.app,
        { type: 'reservation_night.sweep', serviceDate: SWEPT },
        worker(),
      )
      expect(result).toMatchObject({ status: 'accepted' })
      expect(await statusRow(reserved)).toEqual({ status: 'no_show', ended_by_night: true })
      expect(await statusRow(seated)).toEqual({ status: 'finished', ended_by_night: true })
      // A party staff finished before the sweep is none of the sweep's.
      expect(await statusRow(finishedByHand)).toEqual({ status: 'finished', ended_by_night: false })

      await run('reservation.put_back', reserved)
      expect(await statusRow(reserved)).toEqual({ status: 'reserved', ended_by_night: false })
      await run('reservation.undo_put_back', reserved)
      expect(await statusRow(reserved)).toEqual({ status: 'no_show', ended_by_night: true })
    })
  })
})
