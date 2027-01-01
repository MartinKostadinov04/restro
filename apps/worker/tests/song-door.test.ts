// The song door's automatic stop on Postgres (#709; D168, D171): the venue's own closing hour, in
// its own time zone, closes the door with `songs.auto_stop` and no one taps anything.
//
// Two venues stand either side of midnight, both far from UTC in December:
//   - Kolkata (UTC+5:30) closes at 23:30, so its stop (30 minutes before) is 23:00 local, 17:30Z,
//     the same calendar day in both clocks;
//   - Los Angeles (UTC-8) closes at 00:30, so its stop is 00:00 local on the next calendar day,
//     08:00Z, when the UTC date and the venue's service date are already different days.
// Every instant is injected: the tick reads the clock it is given, never the machine's.
import { randomUUID } from 'node:crypto'

import { DEFAULT_ORDERING_SETTINGS, newId, type VenueId } from '@restro/core'
import { setModules, setOpenedModules } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { applyService, type ServiceCommand, type ServiceContext } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { stopSongDoors } from '../src/jobs/song-door'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

/** Friday 2026-12-04's service day: the hours of a night that closes before and after midnight. */
const BEFORE_MIDNIGHT = { opens: '19:00', lastOrders: '23:00', closes: '23:30' }
const AFTER_MIDNIGHT = { opens: '21:00', lastOrders: '00:00', closes: '00:30' }
const at = (iso: string) => new Date(iso)

describe.skipIf(!hasDatabase)('the song door’s automatic stop (#709)', () => {
  let db: TestDatabase
  let pool: DbPool
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let log: Awaited<ReturnType<typeof createLogger>>

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const djAt = (venueId: string, now: Date): ServiceContext => ({
    tenantId,
    venueId: venueId as VenueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: now,
    via: 'tonight',
    now,
  })
  async function dj(venueId: string, now: Date, command: object) {
    const { result } = await applyService(pool, command as ServiceCommand, djAt(venueId, now))
    expect(result.status, JSON.stringify(result)).toBe('accepted')
  }

  /** A venue in a zone, with Friday's hours (or none) and the door opened at `openedAt`. */
  async function venueOpenSince(
    name: string,
    timezone: string,
    hours: unknown,
    openedAt: Date,
    autoStopMinutes?: number,
  ): Promise<string> {
    const venue = await prepareVenue(pool, tenantId, {
      name,
      slug: testSlug('door'),
      timezone,
    })
    const venueId = venue.id
    if (hours !== null) {
      await query(
        `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
        [
          venueId,
          JSON.stringify({
            ...DEFAULT_ORDERING_SETTINGS,
            serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: hours },
          }),
        ],
      )
    }
    await setOpenedModules(pool, tenantId, {
      venueId: venueId as VenueId,
      opened: { song_requests: true },
    })
    await setModules(pool, tenantId, {
      venueId: venueId as VenueId,
      modules: { song_requests: true },
    })
    await dj(venueId, openedAt, {
      type: 'song_prices.set',
      requestMinor: 500,
      greetingMinor: null,
    })
    await dj(venueId, openedAt, {
      type: 'song_settings.set',
      requestsOn: true,
      ...(autoStopMinutes === undefined ? {} : { autoStopMinutes }),
    })
    await dj(venueId, openedAt, { type: 'songs.open_door' })
    return venueId
  }

  const door = async (venueId: string) =>
    (
      await query<{
        requests_open: boolean
        door_by: string | null
        auto_stopped_at: Date | null
        service_date: string
      }>(
        `select requests_open, door_by, auto_stopped_at, service_date::text as service_date
           from restro.song_nights where venue_id = $1`,
        [venueId],
      )
    )[0]
  const stops = async (venueId: string) =>
    await query<{ source: string; actor: string; job_id: string; from_state: string }>(
      `select source, actor, job_id, from_state from restro.log_entries
        where venue_id = $1 and kind = 'songs.door' and details ->> 'byPerson' = 'false'`,
      [venueId],
    )
  const tick = (now: Date) => stopSongDoors(pool, now, log)

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-song-door-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Door club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Door club', $2)`,
      [tenantId, `door-${newId('tn').slice(3, 11)}`],
    )
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Test owner',
      `${ownerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  it('closes a door at 23:00 local, 30 minutes before a 23:30 closing, and not a minute sooner', async () => {
    // 12:00Z is 17:30 in Kolkata, and the door is opened then.
    const venueId = await venueOpenSince(
      'Kolkata',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
    )
    expect((await door(venueId))?.service_date).toBe('2026-12-04')

    expect(await tick(at('2026-12-04T17:29:00Z'))).toBe(0)
    expect((await door(venueId))?.requests_open).toBe(true)

    expect(await tick(at('2026-12-04T17:30:00Z'))).toBe(1)
    expect(await door(venueId)).toMatchObject({ requests_open: false, door_by: null })
    expect((await door(venueId))?.auto_stopped_at).toBeInstanceOf(Date)
    // Rule 2: the Log entry carries its source, the system as actor and this tick's job.
    const [entry, ...rest] = await stops(venueId)
    expect(rest).toEqual([])
    expect(entry).toMatchObject({ actor: 'system', from_state: 'open' })
    expect(entry?.job_id).toMatch(/^song-door-/)
  })

  it('closes a door at 00:00 local when the closing hour is 00:30, on the service date still Friday', async () => {
    // 04:00Z on the 5th is 20:00 on Friday the 4th in Los Angeles.
    const venueId = await venueOpenSince(
      'Los Angeles',
      'America/Los_Angeles',
      AFTER_MIDNIGHT,
      at('2026-12-05T04:00:00Z'),
    )
    expect((await door(venueId))?.service_date).toBe('2026-12-04')

    // 23:59 local: the UTC date is already the 5th, the venue's night is still Friday's.
    expect(await tick(at('2026-12-05T07:59:00Z'))).toBe(0)
    expect((await door(venueId))?.requests_open).toBe(true)

    expect(await tick(at('2026-12-05T08:00:00Z'))).toBe(1)
    expect(await door(venueId)).toMatchObject({
      requests_open: false,
      door_by: null,
      service_date: '2026-12-04',
    })
  })

  it('takes the stop from the venue’s own minutes', async () => {
    const venueId = await venueOpenSince(
      'Kolkata, 10 minutes',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
      10,
    )
    // At 23:00 local the 30-minute venues stop; this one has 20 minutes more.
    await tick(at('2026-12-04T17:40:00Z'))
    expect((await door(venueId))?.requests_open).toBe(true)
    expect(await tick(at('2026-12-04T17:50:00Z'))).toBe(1)
    expect((await door(venueId))?.requests_open).toBe(false)
  })

  it('leaves a night the DJ closed by hand untouched', async () => {
    const venueId = await venueOpenSince(
      'Kolkata, closed by hand',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
    )
    await dj(venueId, at('2026-12-04T15:00:00Z'), { type: 'songs.close_door' })
    const before = await door(venueId)

    expect(await tick(at('2026-12-04T17:35:00Z'))).toBe(0)
    expect(await door(venueId)).toEqual(before)
    expect(await stops(venueId)).toEqual([])
  })

  it('closes a night once however often the tick runs', async () => {
    const venueId = await venueOpenSince(
      'Kolkata, twice',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
    )
    expect(await tick(at('2026-12-04T17:35:00Z'))).toBe(1)
    const stopped = await door(venueId)
    expect(await tick(at('2026-12-04T17:35:00Z'))).toBe(0)
    expect(await tick(at('2026-12-04T17:36:00Z'))).toBe(0)
    expect(await door(venueId)).toEqual(stopped)
    expect(await stops(venueId)).toHaveLength(1)
  })

  it('keeps a night open that the DJ opened again after the stop', async () => {
    const venueId = await venueOpenSince(
      'Kolkata, reopened',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
    )
    expect(await tick(at('2026-12-04T17:35:00Z'))).toBe(1)
    await dj(venueId, at('2026-12-04T17:40:00Z'), { type: 'songs.open_door' })
    expect((await door(venueId))?.requests_open).toBe(true)

    expect(await tick(at('2026-12-04T17:41:00Z'))).toBe(0)
    expect(await tick(at('2026-12-04T18:00:00Z'))).toBe(0)
    expect(await door(venueId)).toMatchObject({ requests_open: true, auto_stopped_at: null })
    expect(await stops(venueId)).toHaveLength(1)
  })

  it('refuses a second automatic stop on a reopened night when the command is called directly', async () => {
    const venueId = await venueOpenSince(
      'Kolkata, direct',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-04T12:00:00Z'),
    )
    expect(await tick(at('2026-12-04T17:35:00Z'))).toBe(1)
    await dj(venueId, at('2026-12-04T17:40:00Z'), { type: 'songs.open_door' })

    const { result } = await applyService(
      pool,
      { type: 'songs.auto_stop', serviceDate: '2026-12-04' },
      {
        tenantId,
        venueId: venueId as VenueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `song-door-${randomUUID()}`,
        now: at('2026-12-04T17:45:00Z'),
      },
    )
    expect(result).toMatchObject({ status: 'refused', code: 'already_auto_stopped' })
    expect(await door(venueId)).toMatchObject({ requests_open: true, auto_stopped_at: null })
    expect(await stops(venueId)).toHaveLength(1)
  })

  it('has no closing hour to stop at for a venue without hours or on a closed weekday', async () => {
    const noHours = await venueOpenSince(
      'No hours',
      'Asia/Kolkata',
      null,
      at('2026-12-04T12:00:00Z'),
    )
    // Saturday has no hours: the door is opened on Saturday's service day.
    const closedDay = await venueOpenSince(
      'Closed Saturday',
      'Asia/Kolkata',
      BEFORE_MIDNIGHT,
      at('2026-12-05T12:00:00Z'),
    )
    expect((await door(closedDay))?.service_date).toBe('2026-12-05')

    expect(await tick(at('2026-12-04T23:00:00Z'))).toBe(0)
    expect(await tick(at('2026-12-05T18:00:00Z'))).toBe(0)
    expect((await door(noHours))?.requests_open).toBe(true)
    expect((await door(closedDay))?.requests_open).toBe(true)
  })
})
