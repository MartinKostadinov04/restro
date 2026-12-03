// The door's counts at the night's close (#408; D144 §3) on a real Postgres, as the restro_app role:
// a night of bookings, walk-ins, a cancelled one, a party not seated and a block is written into
// `service_days.totals` by D144's definitions, a repeated close writes nothing again, a closed night
// whose reservations are changed later is written whole again (D144), and the end of the night's
// reservation group follows its display rules. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { reservations } from '@restro/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { hasDatabase } from '../apply/test-database'
import { idSchema, newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import { type CommandRegistry, defineCommand } from './definition'
import { executeCommand } from './engine'
import { applyService } from './index'
import { readNight } from './night-read'
import {
  nightCountsLockKey,
  noShowRatePercent,
  storedReservationCounts,
} from './reservation-counts'
import { lockReservation } from './reservations/rows'
import { accepted } from './results'

const NIGHT = '2026-01-12'

describe('the no-show rate (D144)', () => {
  const counts = {
    resBookings: 0,
    resWalkIns: 0,
    resArrived: 0,
    resBookingsArrived: 0,
    resNoShows: 0,
    resCancelled: 0,
    resNotSeated: 0,
    resCoversBooked: 0,
    resCoversSeated: 0,
  }
  it('counts reservations, leaves walk-ins out of both sides and says nothing without a divisor', () => {
    expect(noShowRatePercent(counts)).toBeNull()
    expect(
      noShowRatePercent({ ...counts, resNoShows: 1, resBookingsArrived: 3, resArrived: 9 }),
    ).toBe(25)
  })
  it('reads the written counts only when all of them are there', () => {
    expect(storedReservationCounts({ sittings: 3 })).toBeNull()
    expect(storedReservationCounts(counts)).toEqual(counts)
  })
})

/** A reservation row seeded straight into a world; returns its id. */
async function seedReservation(
  world: ServiceWorld,
  night: string,
  kind: string,
  status: string,
  size: number | null,
  deleted = false,
): Promise<string> {
  const id = newId('rv')
  await world.owner.query(
    `insert into restro.reservations
       (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
        seated_at, ended_at, deleted_at, queue_key, source, actor, job_id)
     values ($1, $2, $3, $4, ($4::date + time '20:00') at time zone 'UTC', $5, $6, $7, $8,
             case when $6 in ('seated', 'finished')
                  then ($4::date + time '20:10') at time zone 'UTC' end,
             case when $6 in ('finished', 'no_show', 'cancelled', 'not_seated')
                  then ($4::date + time '23:00') at time zone 'UTC' end,
             case when $9 then now() end, case when $6 = 'waiting' then 'a0' end,
             'staff', 'system', 'test-seed')`,
    [
      id,
      world.tenantId,
      world.venueId,
      night,
      kind,
      status,
      size,
      kind === 'block' ? null : 'Party',
      deleted,
    ],
  )
  return id
}

async function seedSettings(world: ServiceWorld, editPastNights: boolean) {
  await world.owner.query(
    `insert into restro.reservation_settings
       (tenant_id, venue_id, turn_minutes, edit_past_nights, source, actor, job_id)
     values ($1, $2, 90, $3, 'staff', 'system', 'test-seed')
     on conflict (tenant_id, venue_id) do update set edit_past_nights = excluded.edit_past_nights`,
    [world.tenantId, world.venueId, editPastNights],
  )
}

describe.skipIf(!hasDatabase)('the door’s counts at the close (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `service-day-test-${randomUUID()}`,
  })
  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const close = async () =>
    (await applyService(world.app, { type: 'service_day.close', serviceDate: NIGHT }, worker()))
      .result
  const readTotals = async () =>
    (
      await world.owner.query<{ totals: Record<string, number> }>(
        'select totals from restro.service_days where venue_id = $1 and service_date = $2',
        [world.venueId, NIGHT],
      )
    ).rows[0]?.totals

  const ids: Record<string, string> = {}

  beforeAll(async () => {
    world = await openServiceWorld('door-counts')
    ownerId = await world.addUser('owner')
    ids.finishedBooking = await seedReservation(world, NIGHT, 'booking', 'finished', 4)
    ids.noShow = await seedReservation(world, NIGHT, 'booking', 'no_show', 6)
    ids.cancelled = await seedReservation(world, NIGHT, 'booking', 'cancelled', 2)
    await seedReservation(world, NIGHT, 'walk_in', 'finished', 3)
    await seedReservation(world, NIGHT, 'walk_in', 'not_seated', 5)
    await seedReservation(world, NIGHT, 'block', 'reserved', null)
    // Taken out of the book: not counted.
    await seedReservation(world, NIGHT, 'booking', 'no_show', 9, true)
  })
  afterAll(async () => {
    await world?.close()
  })

  it('refuses the close while a party of the night is still Reserved, Waiting or Seated', async () => {
    const open = await seedReservation(world, NIGHT, 'booking', 'seated', 2)
    expect(await close()).toMatchObject({ status: 'refused', code: 'reservations_open' })
    expect(await readTotals()).toBeUndefined()
    // The sweep (or a hostess) finishes it; the next try closes. A block is not a party.
    await world.owner.query(`update restro.reservations set status = 'finished' where id = $1`, [
      open,
    ])
    await world.owner.query(`delete from restro.reservations where id = $1`, [open])
  })

  it('writes them into the night’s totals at the close, once', async () => {
    expect(await close()).toMatchObject({ status: 'accepted', details: { changed: true } })
    const totals = await readTotals()
    // The cancelled booking (2) is in Cancelled alone: neither a booking nor booked covers (#786);
    // the no-show (6) stays in both, promised and not come.
    expect(totals).toMatchObject({
      resBookings: 2,
      resWalkIns: 2,
      resArrived: 2,
      resBookingsArrived: 1,
      resNoShows: 1,
      resCancelled: 1,
      resNotSeated: 1,
      resCoversBooked: 10,
      resCoversSeated: 7,
    })
    // 1 no-show of (1 no-show + 1 booking that arrived); the walk-in and the Not seated are out.
    expect(noShowRatePercent(storedReservationCounts(totals ?? {}) as never)).toBe(50)
    // A repeat of the close changes nothing.
    expect(await close()).toMatchObject({ status: 'accepted', details: { changed: false } })
    expect(await readTotals()).toEqual(totals)
  })

  it('re-rolls a closed night whole when a reservation of it is changed later (D144)', async () => {
    await seedSettings(world, true)
    const before = await readTotals()
    // A stand-in for the night's other numbers: a re-roll leaves every non-`res` key alone.
    await world.owner.query(
      `update restro.service_days
          set totals = totals || '{"sittings": 11, "addedMinor": 4200}'::jsonb
        where venue_id = $1 and service_date = $2`,
      [world.venueId, NIGHT],
    )
    const others = { sittings: 11, addedMinor: 4200 }
    const run = async (type: 'reservation.delete' | 'reservation.restore', id: string) => {
      const { result } = await applyService(
        world.app,
        { type, reservationId: id as never },
        staff(),
      )
      if (result.status !== 'accepted') throw new Error(`${type}: ${result.code}`)
    }

    // The cancelled booking is taken out of the book: only Cancelled moves, since it was never in
    // the bookings or the covers booked (#786).
    await run('reservation.delete', ids.cancelled as string)
    expect(await readTotals()).toMatchObject({
      ...others,
      resBookings: 2,
      resCancelled: 0,
      resNoShows: 1,
      resCoversBooked: 10,
    })
    // So is the no-show: the rate's numerator goes with it.
    await run('reservation.delete', ids.noShow as string)
    expect(await readTotals()).toMatchObject({
      ...others,
      resBookings: 1,
      resNoShows: 0,
      resCoversBooked: 4,
      resArrived: 2,
      resCoversSeated: 7,
    })
    // And the cancelled one is put back: counted again, whole, as Cancelled and nothing else.
    await run('reservation.restore', ids.cancelled as string)
    const after = await readTotals()
    expect(after).toMatchObject({
      ...others,
      resBookings: 1,
      resCancelled: 1,
      resNoShows: 0,
      resCoversBooked: 4,
    })
    // Before the edits the night said otherwise; the same keys are there after, none dropped.
    expect(before).toMatchObject({ resBookings: 2, resNoShows: 1, resCancelled: 1 })
    expect(Object.keys(after ?? {}).sort()).toEqual(
      [...new Set([...Object.keys(before ?? {}), ...Object.keys(others)])].sort(),
    )

    // The page of that night reads the re-rolled counts.
    const read = await readNight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
      day: NIGHT,
    })
    if (!read.ok) throw new Error(read.code)
    expect(read.night.reservations).toMatchObject({
      resBookings: 1,
      resCancelled: 1,
      resNoShows: 0,
      resCoversBooked: 4,
    })
  })
})

describe.skipIf(!hasDatabase)('the door on the end of the night (as the restro_app role)', () => {
  let world: ServiceWorld
  let viewer: string
  const OPEN_NIGHT = '2026-01-14'
  const read = async (day: string) => {
    const result = await readNight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: viewer, sessionId: `sess-${randomUUID()}` },
      day,
    })
    if (!result.ok) throw new Error(result.code)
    return result.night
  }

  beforeAll(async () => {
    world = await openServiceWorld('door-read')
    // A role with `night.view` and nothing of the money.
    viewer = await world.addUser('member')
    await world.addStaff(['night.view'], viewer)
  })
  afterAll(async () => {
    await world?.close()
  })

  it('hides the group where the venue works no reservations', async () => {
    expect((await read(OPEN_NIGHT)).reservations).toBeNull()
  })

  it('shows zeros once reservations are on, with no bookings and no rate', async () => {
    await seedSettings(world, false)
    expect((await read(OPEN_NIGHT)).reservations).toEqual({
      resBookings: 0,
      resWalkIns: 0,
      resArrived: 0,
      resBookingsArrived: 0,
      resNoShows: 0,
      resCancelled: 0,
      resNotSeated: 0,
      resCoversBooked: 0,
      resCoversSeated: 0,
      noShowRate: null,
      // The door's rest (#360): counts are zero, medians have nothing to measure, and a role with
      // night.view alone never gets the prepayment's money.
      door: {
        resBlocks: 0,
        resPrepayAsked: 0,
        resPrepayTaken: 0,
        resPrepayMinor: null,
        resSatSeconds: null,
        resLateSeconds: null,
        resWaitedSeconds: null,
        resBookedAheadSeconds: null,
        resCancelLeadSeconds: null,
      },
    })
  })

  it('counts the rows live while the night is open, for a role with night.view alone and no money', async () => {
    await seedReservation(world, OPEN_NIGHT, 'booking', 'seated', 4)
    await seedReservation(world, OPEN_NIGHT, 'booking', 'no_show', 2)
    await seedReservation(world, OPEN_NIGHT, 'walk_in', 'seated', 3)
    const night = await read(OPEN_NIGHT)
    expect(night.closedAt).toBeNull()
    expect(night.reservations).toMatchObject({
      resBookings: 2,
      resWalkIns: 1,
      resArrived: 2,
      resNoShows: 1,
      resCoversBooked: 6,
      resCoversSeated: 7,
      noShowRate: 50,
    })
    expect(night.full).toBe(false)
    expect(night.money).toBeNull()
  })

  it('leaves a request and a declined request out of the bookings and the covers booked (#786)', async () => {
    const day = '2026-01-15'
    await seedReservation(world, day, 'booking', 'reserved', 4)
    await seedReservation(world, day, 'booking', 'requested', 6)
    await seedReservation(world, day, 'booking', 'declined', 3)
    await seedReservation(world, day, 'booking', 'cancelled', 2)
    // Only the Reserved one was promised and not called off; of the other three, only the
    // cancelled booking is counted anywhere, in Cancelled.
    expect((await read(day)).reservations).toMatchObject({
      resBookings: 1,
      resCoversBooked: 4,
      resCancelled: 1,
      resNoShows: 0,
      resArrived: 0,
      resCoversSeated: 0,
    })
  })
})

describe.skipIf(!hasDatabase)('a night’s counts stay whole (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `counts-test-${randomUUID()}`,
  })
  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const sweep = async (day: string) =>
    (await applyService(world.app, { type: 'reservation_night.sweep', serviceDate: day }, worker()))
      .result
  const close = async (day: string) =>
    (await applyService(world.app, { type: 'service_day.close', serviceDate: day }, worker()))
      .result
  const totalsOf = async (day: string) =>
    (
      await world.owner.query<{ totals: Record<string, number> }>(
        'select totals from restro.service_days where venue_id = $1 and service_date = $2',
        [world.venueId, day],
      )
    ).rows[0]?.totals
  const statusOf = async (id: string) =>
    (
      await world.owner.query<{ status: string }>(
        'select status from restro.reservations where id = $1',
        [id],
      )
    ).rows[0]?.status
  const closeNight = async (day: string) => {
    const result = await close(day)
    if (result.status !== 'accepted') throw new Error(`close: ${result.code}`)
  }
  const remove = async (id: string) => {
    const { result } = await applyService(
      world.app,
      { type: 'reservation.delete', reservationId: id as never },
      staff(),
    )
    if (result.status !== 'accepted') throw new Error(`delete: ${result.code}`)
  }
  /** Waits until a backend is blocked on an advisory lock (not on a row). */
  const untilBlockedOnAdvisoryLock = async () => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await world.owner.query<{ waiting: string }>(
        `select count(*) as waiting from pg_locks
          where locktype = 'advisory' and not granted`,
      )
      if (Number(rows[0]?.waiting) > 0) return
      if (Date.now() > deadline) throw new Error('nothing ever waited for the advisory lock')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  /** Holds the night's counts lock on a connection of its own until `release` is called. */
  const holdCountsLock = async (day: string) => {
    const holder = await world.owner.connect()
    await holder.query('begin')
    await holder.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      nightCountsLockKey(world.venueId, day),
    ])
    return {
      release: async () => {
        await holder.query('commit')
        holder.release()
      },
    }
  }

  beforeAll(async () => {
    world = await openServiceWorld('door-whole')
    ownerId = await world.addUser('owner')
    await seedSettings(world, true)
  })
  afterAll(async () => {
    await world?.close()
  })

  it('counts what the sweep left, when the close follows it in the same tick (D144)', async () => {
    const day = '2026-01-20'
    const reservedBooking = await seedReservation(world, day, 'booking', 'reserved', 4)
    const seatedBooking = await seedReservation(world, day, 'booking', 'seated', 2)
    const finishedBooking = await seedReservation(world, day, 'booking', 'finished', 5)
    const waitingWalkIn = await seedReservation(world, day, 'walk_in', 'waiting', 3)
    const seatedWalkIn = await seedReservation(world, day, 'walk_in', 'seated', 1)
    await seedReservation(world, day, 'block', 'reserved', null)

    // Before the sweep the night is not closable: its unfinished parties would freeze into the counts.
    expect(await close(day)).toMatchObject({ status: 'refused', code: 'reservations_open' })
    expect(await totalsOf(day)).toBeUndefined()

    expect(await sweep(day)).toMatchObject({ status: 'accepted', details: { changed: true } })
    await closeNight(day)

    // The sweep's statuses: Seated → Finished, a booking still Reserved → No-show, Waiting → Not seated.
    expect(await statusOf(reservedBooking)).toBe('no_show')
    expect(await statusOf(seatedBooking)).toBe('finished')
    expect(await statusOf(finishedBooking)).toBe('finished')
    expect(await statusOf(waitingWalkIn)).toBe('not_seated')
    expect(await statusOf(seatedWalkIn)).toBe('finished')
    // And the counts are those statuses, not the ones before the sweep.
    expect(await totalsOf(day)).toMatchObject({
      resBookings: 3,
      resWalkIns: 2,
      resArrived: 3,
      resBookingsArrived: 2,
      resNoShows: 1,
      resCancelled: 0,
      resNotSeated: 1,
      resCoversBooked: 11,
      resCoversSeated: 8,
    })
  })

  describe('which night a command re-rolls', () => {
    const NIGHT_A = '2026-01-21'
    const NIGHT_B = '2026-01-22'
    const WRITER = z.strictObject({ type: z.literal('test.write'), reservationId: idSchema('rv') })
    /** A writer that never sets `updated_at` to the transaction clock, and says (or not) which night it wrote. */
    const registry = (touch: boolean): CommandRegistry => ({
      'test.write': defineCommand({
        schema: WRITER,
        origins: ['worker'],
        permission: null,
        idempotency: 'by_nature',
        handle: async (stx, command) => {
          const row = await lockReservation(stx, command.reservationId)
          if (row === null) throw new Error('the seeded row is gone')
          await stx.tx
            .update(reservations)
            .set({ status: 'cancelled', updatedAt: new Date('2000-01-01T00:00:00Z') })
            .where(eq(reservations.id, row.id))
          if (touch) stx.touchNight(row.serviceDate)
          return accepted(null)
        },
      }),
    })
    const write = async (touch: boolean, id: string) =>
      (
        await executeCommand(
          world.app,
          registry(touch),
          { type: 'test.write', reservationId: id },
          worker(),
        )
      ).status

    it('counts a row whatever its updated_at says, because the command names its night', async () => {
      const kept = await seedReservation(world, NIGHT_A, 'booking', 'finished', 2)
      const changed = await seedReservation(world, NIGHT_A, 'booking', 'finished', 3)
      await closeNight(NIGHT_A)
      expect(await totalsOf(NIGHT_A)).toMatchObject({ resBookings: 2, resCancelled: 0 })
      // The row is written with an `updated_at` from years ago: the old match on `now()` missed it.
      expect(await write(true, changed)).toBe('accepted')
      // Cancelled, the changed booking leaves the bookings and the covers booked (#786).
      expect(await totalsOf(NIGHT_A)).toMatchObject({
        resBookings: 1,
        resArrived: 1,
        resCancelled: 1,
        resCoversBooked: 2,
        resCoversSeated: 2,
      })
      expect(await statusOf(kept)).toBe('finished')
    })

    it('leaves the closed night alone when the command names no night', async () => {
      // The contract the other way around: nothing is guessed from the rows or the clock.
      const row = await seedReservation(world, NIGHT_B, 'booking', 'finished', 2)
      await closeNight(NIGHT_B)
      expect(await write(false, row)).toBe('accepted')
      expect(await totalsOf(NIGHT_B)).toMatchObject({ resBookings: 1, resCancelled: 0 })
    })
  })

  describe('one writer of a night’s counts at a time', () => {
    it('makes a re-roll wait for the night’s counts lock, and finish once it is let go', async () => {
      const day = '2026-01-23'
      const a = await seedReservation(world, day, 'booking', 'finished', 2)
      await seedReservation(world, day, 'booking', 'finished', 3)
      await closeNight(day)

      const holder = await holdCountsLock(day)
      let done = false
      const rerolled = remove(a).then(() => {
        done = true
      })
      await untilBlockedOnAdvisoryLock()
      expect(done).toBe(false)
      expect(await totalsOf(day)).toMatchObject({ resBookings: 2 })
      await holder.release()
      await rerolled
      expect(await totalsOf(day)).toMatchObject({ resBookings: 1, resCoversBooked: 3 })
    })

    it('is a lock of this venue and this date alone: another night’s writers go on', async () => {
      const day = '2026-01-24'
      const other = '2026-01-25'
      const a = await seedReservation(world, day, 'booking', 'finished', 2)
      await closeNight(day)
      const holder = await holdCountsLock(other)
      try {
        await remove(a)
      } finally {
        await holder.release()
      }
      expect(await totalsOf(day)).toMatchObject({ resBookings: 0 })
    })

    it('makes the close wait for it too, so a booking in flight is not missed', async () => {
      const day = '2026-01-26'
      await seedReservation(world, day, 'booking', 'finished', 2)
      const holder = await holdCountsLock(day)
      let done = false
      const closing = closeNight(day).then(() => {
        done = true
      })
      await untilBlockedOnAdvisoryLock()
      expect(done).toBe(false)
      expect(await totalsOf(day)).toBeUndefined()
      await holder.release()
      await closing
      expect(await totalsOf(day)).toMatchObject({ resBookings: 1 })
    })

    it('keeps both changes when two commands re-roll the same closed night together', async () => {
      const day = '2026-01-27'
      const a = await seedReservation(world, day, 'booking', 'finished', 2)
      const b = await seedReservation(world, day, 'booking', 'finished', 3)
      await seedReservation(world, day, 'booking', 'finished', 4)
      await closeNight(day)
      await world.saveTogether([() => remove(a), () => remove(b)])
      // Each saw only its own change; the second counted on top of the first.
      expect(await totalsOf(day)).toMatchObject({ resBookings: 1, resCoversBooked: 4 })
    })
  })
})
