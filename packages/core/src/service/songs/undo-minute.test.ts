// A song just marked played stays closed to a new request while the DJ can still undo the mark, even
// where the venue set the pause between two requests for one song to 0 (#1216, D209), on a real
// Postgres as the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every
// integration test of this folder is.
//
// The scene: the DJ marks a song played by mistake, a guest asks for that song within the minute, and
// the DJ taps undo. A song has one live request a night (`song_requests_live_song_unique`), so the new
// one stood in the way of the old one: the undo failed, the first request stayed played, and after the
// minute its guests' money was taken for a song nobody heard.
//
// What is held here is each side of the rule that closes it: the pause is never shorter than the
// undo, the two are read off one clock, an undone mark leaves no pause behind, and an undo that a new
// request overtakes at the very end of the minute is told the minute has passed.
//
// The money is the other thing waiting for that minute to end (#1241). The last cases here hold the
// two apart: no undo is accepted once a guest's money has been taken, nor once the worker may ask the
// provider for it, however early the undo was tapped. Money still not taken long after that is told to
// Restro's team, and not before (#1261). What the worker does about it is proved against the simulated
// provider in `apps/worker/tests/song-holds.test.ts`.
import { createHash, randomUUID } from 'node:crypto'

import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { PAYMENT_STUCK_MS } from '../alert-rules'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import type { ServiceResult } from '../results'
import { MARK_UNDO_MS, SONG_TAKE_AFTER_MS } from './rows'
import { cardOf, confirmCard, endCard, workerRuns } from './test-cards'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const PRICE = 500
const WORLD = 'songs-undo-minute'
const TOO_SOON = { status: 'refused', code: 'song_on_cooldown' }
const TOO_LATE = { status: 'refused', code: 'undo_window_closed' }

describe.skipIf(!hasDatabase)('the minute after a play-mark (D209, as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let dj: ServiceContext
  let deviceId: string
  const songIds: string[] = []

  const owner = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: new Date(),
    via: 'tonight',
  })
  const run = async (command: Record<string, unknown>, context: ServiceContext) =>
    (await applyService(world.app, await seenNow(world, command), context)).result
  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = await run(command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
  }

  async function freshSong(): Promise<string> {
    const id = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`, `${id} Song`],
    )
    songIds.push(id)
    return id
  }

  /** A guest's tap on a song. `serverAheadMs` is how far the web server's own clock is off. */
  const tap = (
    who: string,
    songId: string,
    { free = false, serverAheadMs = 0 }: { free?: boolean; serverAheadMs?: number } = {},
  ) =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(free ? { free: true } : { handleHash: handleOf(who) }),
      },
      {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'guest',
        actor: { kind: 'guest' },
        jobId: `guest-${randomUUID()}`,
        ...(serverAheadMs === 0 ? {} : { now: new Date(Date.now() + serverAheadMs) }),
      },
    )
  const requestIdOf = (result: ServiceResult): string => {
    expect(result.status, JSON.stringify(result)).toBe('accepted')
    return (result as unknown as { details: { songRequestId: string } }).details.songRequestId
  }

  const markPlayed = (id: string) => run({ type: 'songs.mark_played', songRequestId: id }, dj)
  const markNotPlayed = (id: string) =>
    run({ type: 'songs.mark_not_played', songRequestId: id, reason: 'not_my_set' }, dj)
  const undo = (id: string) => run({ type: 'songs.undo_mark', songRequestId: id }, dj)

  const setPause = (sameSongMinutes: number) =>
    accepted({ type: 'song_settings.set', sameSongMinutes }, owner())

  const statusOf = async (id: string) =>
    (await world.owner.query('select status from restro.song_requests where id = $1', [id])).rows[0]
      ?.status as string
  /** The requests for this song that are still open: one at most, by the table's own index. */
  const liveOf = async (songId: string) =>
    (
      await world.owner.query(
        `select id from restro.song_requests
          where venue_id = $1 and song_id = $2 and settled_at is null`,
        [world.venueId, songId],
      )
    ).rows.map((row) => row.id as string)

  /** What the payment keeps of one kind: its own entries, in the order they were written. */
  const traceOf = async (paymentId: string, kind: string) =>
    (
      await world.owner.query<{
        reason: string
        state: string | null
        request: string | null
        details: Record<string, unknown>
        retention: string
      }>(
        `select reason, to_state as state, song_request_id as request, details, retention
           from restro.log_entries where payment_id = $1 and kind = $2 order by seq`,
        [paymentId, kind],
      )
    ).rows

  /** A song a guest has paid for, just marked played. */
  async function playedSong(who: string): Promise<{ song: string; id: string }> {
    const song = await freshSong()
    const id = requestIdOf(await tap(who, song))
    await confirmCard(world, id, sessionOf(who))
    expect(await markPlayed(id)).toMatchObject({ status: 'accepted' })
    return { song, id }
  }

  /**
   * Lets time pass since the mark: both of its times move back together, as they were written
   * together. The commands then read the database's own clock against them.
   */
  async function pass(id: string, ms: number) {
    await world.owner.query(
      `update restro.song_requests set marked_at = marked_at - make_interval(secs => $2::float8 / 1000)
        where id = $1`,
      [id, ms],
    )
    await world.owner.query(
      `update restro.song_cooldowns
          set last_played_at = last_played_at - make_interval(secs => $2::float8 / 1000)
        where last_request_id = $1`,
      [id, ms],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld(WORLD)
    // The night ends twelve hours from now. Some guests below ask on a server clock about a minute
    // off, which around 07:00, the usual end, would put them in another night than the open door.
    await world.owner.query(
      `update restro.venues
          set service_day_ends_at = date_trunc('minute', now() at time zone timezone + interval '12 hours')::time
        where id = $1`,
      [world.venueId],
    )
    ownerId = await world.addUser('owner')
    // The DJ on the venue's tablet: their taps write the device's row first, which is where the
    // tests below hold one of them up before it reaches the night's lock.
    const sessionId = `sess-${randomUUID()}`
    deviceId = await world.addSharedDevice(sessionId)
    const djId = await world.addStaff(['songs.queue'])
    await world.owner.query(
      `update restro.staff_members set pin_hmac = $2, pin_sealed = 'sealed',
              pin_set_at = now() - interval '1 hour' where id = $1`,
      [djId, 'd'.repeat(64)],
    )
    await world.owner.query(
      'update restro.shared_devices set person_staff_member_id = $2, person_at = now() where id = $1',
      [deviceId, djId],
    )
    dj = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor: { kind: 'staff', staffMemberId: djId, sessionId },
      jobId: `staff-${randomUUID()}`,
      via: 'tonight',
    }
    await world.switchSongRequestsOn()
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    await accepted({ type: 'song_prices.set', requestMinor: PRICE, greetingMinor: null }, owner())
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        freeRequestsPerGuest: 20,
      },
      owner(),
    )
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 10 }, owner())
    await accepted({ type: 'songs.open_door' }, owner())
  }, 180_000)

  beforeEach(async () => {
    await world.owner.query(
      `update restro.song_awaiting set left_at = now() where venue_id = $1 and left_at is null`,
      [world.venueId],
    )
    await world.owner.query(
      `update restro.song_requests
          set status = 'swept', reason = 'night_ended', settled_at = now(), release_by = null
        where venue_id = $1 and settled_at is null`,
      [world.venueId],
    )
    await setPause(0)
  })

  afterAll(async () => {
    if (world !== undefined) {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await world.close()
    }
    if (songIds.length > 0) {
      const pool = openOwnerPool()
      try {
        await pool.query('delete from restro.songs where id = any($1::text[])', [songIds])
      } finally {
        await pool.end()
      }
    }
  })

  describe('where the venue set the pause to 0', () => {
    it('refuses a new request within the minute, and the undo then gives the first one back', async () => {
      const { song, id } = await playedSong('ana')
      expect(await tap('boris', song)).toMatchObject(TOO_SOON)
      // Neither door: a free request takes the song's one live place as a paid one does.
      expect(await tap('clara', song, { free: true })).toMatchObject(TOO_SOON)
      await pass(id, MARK_UNDO_MS - 10_000)
      expect(await tap('boris', song)).toMatchObject(TOO_SOON)

      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      expect(await statusOf(id)).toBe('with_dj')
      expect(await liveOf(song)).toEqual([id])
      // The first guest's money: still held, and no road to taking it.
      const card = await cardOf(world, id, sessionOf('ana'))
      expect(card.state).toBe('held')
      expect(
        await workerRuns(world, {
          type: 'songs.capture_hold',
          paymentId: card.id,
          capturedMinor: PRICE,
        }),
      ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
    })

    it('takes a new request once the minute is over, and refuses a late undo', async () => {
      const { song, id } = await playedSong('ana')
      await pass(id, MARK_UNDO_MS)
      const next = requestIdOf(await tap('boris', song))
      expect(next).not.toBe(id)
      expect(await undo(id)).toMatchObject(TOO_LATE)
      expect(await statusOf(id)).toBe('played')
      expect(await liveOf(song)).toEqual([next])
    })

    it('lets another guest join the song at once when the mark was undone', async () => {
      const { song, id } = await playedSong('ana')
      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      expect(requestIdOf(await tap('boris', song))).toBe(id)
    })

    it('starts no pause for a song marked as not played', async () => {
      const song = await freshSong()
      const id = requestIdOf(await tap('ana', song, { free: true }))
      expect(await markNotPlayed(id)).toMatchObject({ status: 'accepted' })
      expect(requestIdOf(await tap('boris', song))).not.toBe(id)
    })
  })

  // The song was not played after all, so nothing holds back the next request for it once this one
  // is over, whatever the venue's pause is (D164: an undo restores the cooldown too).
  describe.each([0, 30])('an undone mark, with the pause at %i', (minutes) => {
    beforeEach(() => setPause(minutes))

    it('leaves no pause behind when the DJ then does not play the song', async () => {
      const { song, id } = await playedSong('ana')
      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      expect(await markNotPlayed(id)).toMatchObject({ status: 'accepted' })
      expect(requestIdOf(await tap('boris', song))).not.toBe(id)
    })

    it('leaves no pause behind when nobody stands behind the song any more (D207)', async () => {
      const song = await freshSong()
      const id = requestIdOf(await tap('ana', song))
      await confirmCard(world, id, sessionOf('ana'))
      await endCard(world, id, sessionOf('ana'), 'hold_expired')
      expect(await markPlayed(id)).toMatchObject({ status: 'accepted' })
      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      expect(await statusOf(id)).toBe('released')
      expect(requestIdOf(await tap('boris', song))).not.toBe(id)
    })

    it('starts the pause again when the song is then played', async () => {
      const { song, id } = await playedSong('ana')
      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      expect(await markPlayed(id)).toMatchObject({ status: 'accepted' })
      expect(await tap('boris', song)).toMatchObject(TOO_SOON)
    })
  })

  it.each([1, 2, 30])('keeps a pause of %i minutes in full', async (minutes) => {
    await setPause(minutes)
    const { song, id } = await playedSong('ana')
    await pass(id, minutes * 60_000 - 10_000)
    expect(await tap('boris', song)).toMatchObject(TOO_SOON)
    await pass(id, 10_000)
    expect(requestIdOf(await tap('boris', song))).not.toBe(id)
  })

  // The mark's time is the database's, and so is the undo's. A web server whose own clock is off
  // would open the song while the undo still runs, or keep it closed after.
  describe.each([0, 1])('read off the database’s clock, with the pause at %i', (minutes) => {
    beforeEach(() => setPause(minutes))

    it('refuses within the minute although the server’s clock says it is over', async () => {
      const { song } = await playedSong('ana')
      expect(await tap('boris', song, { serverAheadMs: MARK_UNDO_MS + 1_000 })).toMatchObject(
        TOO_SOON,
      )
    })

    it('accepts after the minute although the server’s clock says it still runs', async () => {
      const { song, id } = await playedSong('ana')
      await pass(id, MARK_UNDO_MS)
      expect(await tap('boris', song, { serverAheadMs: -30_000 })).toMatchObject({
        status: 'accepted',
      })
    })
  })

  // A command's time is the moment its transaction began, so an undo that began inside the minute can
  // reach the night's lock after a request that began just past it. Both really run here: the undo is
  // held up on a row, and the mark's times are then set so that the minute ends between the two.
  describe('an undo and a new request at the very end of the minute', () => {
    /** Holds one row, starts the undo against it, and ends the minute just after the undo began. */
    async function atTheLastInstant<T>(
      row: { readonly text: string; readonly params: readonly unknown[] },
      id: string,
      meanwhile: (release: () => Promise<void>) => Promise<T>,
    ): Promise<{ undone: ServiceResult; asked: T }> {
      const holder = await world.owner.connect()
      let held = true
      const release = async () => {
        if (!held) return
        held = false
        await holder.query('commit')
      }
      try {
        await holder.query('begin')
        await holder.query(row.text, [...row.params])
        const undoing = undo(id)
        // Looked at below; a throw before that must not count as unhandled.
        undoing.catch(() => undefined)
        await waiting(1)
        for (const [table, column, key] of [
          ['song_requests', 'marked_at', 'id'],
          ['song_cooldowns', 'last_played_at', 'last_request_id'],
        ] as const) {
          await world.owner.query(
            `update restro.${table}
                set ${column} = (select min(xact_start) from pg_stat_activity
                                  where application_name = $2 and wait_event_type = 'Lock')
                                - make_interval(secs => $3::float8 / 1000)
              where ${key} = $1`,
            [id, `restro-core-${WORLD}-tests`, MARK_UNDO_MS - 50],
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 60))
        const asked = await meanwhile(release)
        await release()
        return { undone: await undoing, asked }
      } finally {
        await release()
        holder.release()
      }
    }

    /** Waits until this many of this file's own commands are blocked on a lock. */
    async function waiting(count: number) {
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await world.owner.query<{ waiting: number }>(
          `select count(*)::int as waiting from pg_stat_activity
            where application_name = $1 and wait_event_type = 'Lock'`,
          [`restro-core-${WORLD}-tests`],
        )
        if ((rows[0]?.waiting ?? 0) >= count) return
        if (Date.now() > deadline) throw new Error(`${count} commands never waited for a lock`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it('tells the DJ the minute has passed when the new request got there first', async () => {
      const { song, id } = await playedSong('ana')
      const { undone, asked } = await atTheLastInstant(
        {
          text: 'select 1 from restro.shared_devices where id = $1 for update',
          params: [deviceId],
        },
        id,
        () => tap('boris', song),
      )
      const next = requestIdOf(asked)
      expect(next).not.toBe(id)
      expect(undone).toMatchObject(TOO_LATE)
      expect(await statusOf(id)).toBe('played')
      expect(await liveOf(song)).toEqual([next])
    })

    it('adds the guest to the song when the undo got there first', async () => {
      const { song, id } = await playedSong('ana')
      const { undone, asked } = await atTheLastInstant(
        {
          text: 'select 1 from restro.song_nights where venue_id = $1 for update',
          params: [world.venueId],
        },
        id,
        async (release) => {
          const asking = tap('boris', song)
          asking.catch(() => undefined)
          await waiting(2)
          await release()
          return await asking
        },
      )
      expect(undone).toMatchObject({ status: 'accepted' })
      expect(requestIdOf(asked)).toBe(id)
      expect(await liveOf(song)).toEqual([id])
    })

    it('is refused once the money was taken while it waited, and the song stays played (#1241)', async () => {
      const { song, id } = await playedSong('ana')
      const card = await cardOf(world, id, sessionOf('ana'))
      const { undone, asked } = await atTheLastInstant(
        {
          text: 'select 1 from restro.shared_devices where id = $1 for update',
          params: [deviceId],
        },
        id,
        () =>
          workerRuns(world, {
            type: 'songs.capture_hold',
            paymentId: card.id,
            capturedMinor: PRICE,
          }),
      )
      expect(asked).toMatchObject({ status: 'accepted' })
      expect(undone).toMatchObject(TOO_LATE)
      expect(await statusOf(id)).toBe('played')
      expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('captured')
      expect(await liveOf(song)).toEqual([])
    })
  })

  // The money's side of the minute (#1241): the worker's last look before it asks the provider.
  describe('the moment the money may be taken (#1241)', () => {
    const isDue = async (paymentId: string) => {
      const result = await workerRuns(world, { type: 'songs.hold_due', paymentId })
      expect(result.status, JSON.stringify(result)).toBe('accepted')
      return (result as { details: Record<string, unknown> }).details
    }

    it('comes some seconds after the DJ’s minute, and the answer says how long is left', async () => {
      const { id } = await playedSong('ana')
      const card = await cardOf(world, id, sessionOf('ana'))
      await pass(id, MARK_UNDO_MS)
      const early = await isDue(card.id)
      expect(early).toMatchObject({ due: false })
      expect(early.leftMs).toBeGreaterThan(0)
      expect(early.leftMs).toBeLessThanOrEqual(SONG_TAKE_AFTER_MS - MARK_UNDO_MS)
      await pass(id, SONG_TAKE_AFTER_MS - MARK_UNDO_MS)
      expect(await isDue(card.id)).toEqual({ due: true, leftMs: 0 })
      // A look and nothing else: the hold stands until the provider has answered.
      expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('held')
    })

    it('never comes for a song that is not played, whose mark was undone, or is taken already', async () => {
      const song = await freshSong()
      const waiting = requestIdOf(await tap('ana', song))
      await confirmCard(world, waiting, sessionOf('ana'))
      const card = await cardOf(world, waiting, sessionOf('ana'))
      expect(await isDue(card.id)).toEqual({ due: false, leftMs: null })
      await markPlayed(waiting)
      await undo(waiting)
      expect(await isDue(card.id)).toEqual({ due: false, leftMs: null })
      await markPlayed(waiting)
      await pass(waiting, SONG_TAKE_AFTER_MS)
      await workerRuns(world, {
        type: 'songs.capture_hold',
        paymentId: card.id,
        capturedMinor: PRICE,
      })
      expect(await isDue(card.id)).toEqual({ due: false, leftMs: null })
    })

    // Restro's team is told once money that may be taken has not been taken for the recovery's bound
    // (#1261). The recovery reads the mark before the command runs, so the command goes by the mark
    // that stands now. Read 9 seconds early, which is less than `SONG_TAKE_AFTER_MS` adds to the DJ's
    // minute, so a bound counted from the end of that minute fails here.
    it('tells Restro’s team when the stuck bound has passed since, and not seconds before', async () => {
      const early = 9_000
      const { id } = await playedSong('ana')
      const card = await cardOf(world, id, sessionOf('ana'))
      const isStuck = async () =>
        (
          (await workerRuns(world, { type: 'songs.hold_stuck', paymentId: card.id })) as {
            details?: Record<string, unknown>
          }
        ).details
      /** Dates the payment's own last change, past the trigger that would date it now. */
      const changedAgo = async (ms: number) => {
        const client = await world.owner.connect()
        try {
          await client.query('begin')
          await client.query('set local session_replication_role = replica')
          await client.query(
            `update restro.payments
                set updated_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
              where id = $1`,
            [card.id, ms],
          )
          await client.query('commit')
        } finally {
          client.release()
        }
      }
      const nothing = { state: 'held', changed: false }

      await changedAgo(60 * 60_000)
      expect(await isStuck()).toEqual(nothing)
      await pass(id, SONG_TAKE_AFTER_MS + PAYMENT_STUCK_MS - early)
      expect(await isStuck()).toEqual(nothing)
      await pass(id, early)
      // The payment's own last change counts as the mark does: whichever came later.
      await changedAgo(PAYMENT_STUCK_MS - early)
      expect(await isStuck()).toEqual(nothing)
      await changedAgo(PAYMENT_STUCK_MS)
      expect(await isStuck()).toEqual({ state: 'held', changed: true })
      expect(await isStuck()).toEqual(nothing)
      const raised = await world.owner.query(
        'select kind, audience, details from restro.alerts where subject_id = $1',
        [card.id],
      )
      expect(raised.rows).toEqual([
        {
          kind: 'payment_stuck',
          audience: 'restro',
          details: { paymentId: card.id, songRequestId: id, state: 'held', code: 'not_taken' },
        },
      ])
      // The payment itself keeps that the team was told, once (#1290).
      expect(await traceOf(card.id, 'payment.team_told')).toEqual([
        {
          reason: 'not_moving',
          state: 'held',
          request: id,
          details: { providerKind: expect.any(String), code: 'not_taken' },
          retention: 'record',
        },
      ])
    })

    // The provider says it took the money and Restro refuses to write it down: the refusal rolls the
    // command back, and what the payment keeps of it survives as the team's alert does (#1290).
    it('keeps on the payment that a card was charged and not recorded, once for each reason', async () => {
      const { id } = await playedSong('ana')
      const card = await cardOf(world, id, sessionOf('ana'))
      const charge = (capturedMinor: number) =>
        workerRuns(world, { type: 'songs.capture_hold', paymentId: card.id, capturedMinor })
      const told = async () =>
        (await traceOf(card.id, 'payment.team_told')).map((entry) => [
          entry.reason,
          entry.state,
          entry.details.code,
        ])
      for (const answer of await Promise.all([charge(PRICE), charge(PRICE), charge(PRICE)])) {
        expect(answer).toMatchObject({ status: 'refused', code: 'capture_not_due' })
      }
      const notDue = ['charge_not_recorded', 'held', 'capture_not_due']
      expect(await told()).toEqual([notDue])
      // The alert done, the same thing is no news on the payment, while its team is told again.
      const alertsOf = async () =>
        (await world.owner.query('select id from restro.alerts where subject_id = $1', [card.id]))
          .rows.length
      expect(await alertsOf()).toBe(1)
      await world.owner.query(
        "update restro.alerts set done_at = now(), done_by = 'system' where subject_id = $1",
        [card.id],
      )
      await charge(PRICE)
      expect(await alertsOf()).toBe(2)
      expect(await told()).toEqual([notDue])

      await pass(id, SONG_TAKE_AFTER_MS)
      expect(await charge(PRICE + 1)).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
      expect(await told()).toEqual([notDue, ['charge_not_recorded', 'held', 'captured_above_due']])
      expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('held')
    }, 30_000)

    it('keeps why a hold could not be ended after a removal, once, with the hold as it is', async () => {
      const { id } = await playedSong('ana')
      expect(await undo(id)).toMatchObject({ status: 'accepted' })
      const card = await cardOf(world, id, sessionOf('ana'))
      const gone = () => workerRuns(world, { type: 'songs.account_gone', paymentId: card.id })
      const why = async () =>
        (await traceOf(card.id, 'payment.not_ended')).map((entry) => entry.reason)
      const same = { state: 'held', changed: false }
      const before = await world.owner.query(
        'select state, account_ref, checks from restro.payment_accounts where venue_id = $1',
        [world.venueId],
      )
      await world.owner.query(
        'update restro.payments set provider_account_ref = $2 where id = $1',
        [card.id, before.rows[0]?.account_ref],
      )
      expect(await gone()).toMatchObject({
        status: 'accepted',
        details: { ...same, notEnded: 'account_not_removed' },
      })
      expect(await why()).toEqual(['account_not_removed'])

      // The account is removed while an ask for the money has no answer, and the song is not played.
      await world.owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
         values ($1, $2, $3, 'capture', 'attempting', 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, card.id],
      )
      try {
        expect(
          await workerRuns(world, {
            type: 'payment_account.lost',
            accountRef: before.rows[0]?.account_ref,
          }),
        ).toMatchObject({ status: 'accepted' })
        const asked = await Promise.all([gone(), gone(), gone()])
        for (const answer of asked) {
          expect(answer).toMatchObject({
            status: 'accepted',
            details: { ...same, notEnded: 'request_not_played' },
          })
        }
        expect(await why()).toEqual(['account_not_removed', 'request_not_played'])
        expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('held')
      } finally {
        for (const row of before.rows) {
          await world.owner.query(
            'update restro.payment_accounts set state = $2, checks = $3::jsonb where venue_id = $1',
            [world.venueId, row.state, JSON.stringify(row.checks)],
          )
        }
      }
    }, 30_000)

    // An undo's own time is the moment it began. One that began inside the minute and only then lost
    // its way - its locks, a stalled server - must still not be accepted once the worker may already
    // have asked the provider. Each lock is waited for two seconds at most, so it is held up here on
    // its way to the night instead.
    it('ends the undo as well, however early it was tapped', async () => {
      const { id } = await playedSong('ana')
      const card = await cardOf(world, id, sessionOf('ana'))
      const send = pg.Client.prototype.query
      const late = SONG_TAKE_AFTER_MS + 200
      let heldUp = false
      let sinceTheMark = Number.NaN
      const slow = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const forward = () => Reflect.apply(send, this, args)
        const text = String((args[0] as { text?: string } | undefined)?.text ?? args[0])
        if (heldUp || !/song_nights.* for update/s.test(text)) return forward()
        heldUp = true
        // The mark is dated from this very transaction's own beginning, 59.5 seconds before it, so
        // that however slow the machine is the undo did begin inside the minute.
        const holdUp = async () => {
          const began = (await Reflect.apply(send, this, ['select now() as at'])).rows[0].at as Date
          await world.owner.query('update restro.song_requests set marked_at = $2 where id = $1', [
            id,
            new Date(began.getTime() - (MARK_UNDO_MS - 500)),
          ])
          const mark = await world.owner.query(
            `select extract(epoch from $2::timestamptz - marked_at)::float8 * 1000 as before,
                    extract(epoch from clock_timestamp() - marked_at)::float8 * 1000 as already
               from restro.song_requests where id = $1`,
            [id, began],
          )
          sinceTheMark = mark.rows[0]?.before
          await new Promise((resolve) => setTimeout(resolve, late - mark.rows[0]?.already))
          return await forward()
        }
        return holdUp()
      } as unknown as typeof send)
      try {
        const undoing = undo(id)
        undoing.catch(() => undefined)
        expect(await undoing).toMatchObject(TOO_LATE)
        // Refused for how long it waited, and not because its own minute was over.
        expect(heldUp).toBe(true)
        expect(sinceTheMark).toBeLessThan(MARK_UNDO_MS)
      } finally {
        slow.mockRestore()
      }
      expect(await statusOf(id)).toBe('played')
      expect(await isDue(card.id)).toEqual({ due: true, leftMs: 0 })
    }, 40_000)
  })
})
