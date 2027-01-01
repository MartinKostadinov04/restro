// Integration tests of the song-request rows on a real Postgres, through `applyService` and the
// `restro_app` role (ticket #521; D162 to D171). They cover what the ticket asks to be proved
// against the database rather than in memory:
//
// 1. **Two guests asking for one song make two payment rows on one request** - never one row with a
//    bigger number (D162 point 5, D166).
// 2. **The capture road end to end**: a hold cannot be taken while the request is unmarked, nor
//    inside the DJ's undo window, and is taken once that window has passed. The property test
//    beside this one (`capture-paths.test.ts`) proves the same rule over every state in memory.
// 3. **Each venue's rows are its own** under row-level security, a guest reaches only his own
//    request through his session, and the DJ's key is its own: an account holding `songs.queue`
//    alone cannot touch the venue's settings, its prices or the door.
// 4. **A withdrawn, a refused, a released and a swept request are told apart in the Log**, each by
//    its own status, and **a release is never written as a refund** (row 1.18).
//
// Two details of the set-up are the real rules rather than convenience. The awaiting-play set is
// sized to one and one request parks in it, so every later request stays `waiting` - the only state
// a guest may withdraw from (D165). And the clock is the database's (`now()`), as every service
// write's is, so the tests that need time to have passed move the row's own timestamp rather than
// the context's clock, which those commands never read.
//
// The sweep closes the night's door, so it runs in the last test of the file, and the module's own
// switch (D155, #461) is tested after it: a venue with song requests off refuses them before the
// door is even read.
//
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.

import { createHash, randomUUID } from 'node:crypto'
import { withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { prepareModules } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { confirmCard } from './test-cards'

/** A session hash as the guest page sends one: the sha-256 of its cookie, never the cookie. */
const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')

/** A payment handle's hash, which the guest's page mints for its own card form (D127 2.2). */
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

/**
 * One song per ask in this file: a song already asked for tonight gets a second ask, not a second
 * request.
 */
const TITLES = [
  'Park',
  'Two Rows',
  'Capture',
  'Tenancy',
  'Stranger',
  'Key',
  'Gone',
  'Unplayed',
  'Late',
  'End',
  'Held',
  'Quit',
]

describe.skipIf(!hasDatabase)('the song-request rows (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let night: string
  const songs = new Map<string, string>()

  const guest = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
  })

  const person = (userId: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    // The settings and the prices ask for a recent sign-in (D122 section 7); the DJ's taps do not.
    signedInAt: new Date(),
    via: 'tonight',
  })

  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `worker-${randomUUID()}`,
  })

  const run = async (command: Record<string, unknown>, context: ServiceContext) =>
    (await applyService(world.app, await seenNow(world, command), context)).result

  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = await run(command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

  /** Asks for the song named `title` as `who`, and returns the new request's id. */
  async function ask(who: string, title: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: songs.get(title),
        handleHash: handleOf(who),
      },
      guest(),
    )
    expect(typeof details.songRequestId, `${title}: ${JSON.stringify(details)}`).toBe('string')
    return details.songRequestId as string
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs')
    ownerId = await world.addUser('owner')
    // Song requests are a module, and a venue starts with no access to it (D155, D210): no song
    // command of this file can be accepted before it is on.
    await world.switchSongRequestsOn()
    // The DJ's own account: his one key and nothing else, which is what keeps him off the bills.
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djId)
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    // Our own song catalogue, which SR-2's music search will write (#522, D173).
    for (const title of TITLES) {
      const id = newId('sg')
      await world.owner.query(
        `insert into restro.songs
           (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
         values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
        [id, `ref-${id}`, `${title} Song`],
      )
      songs.set(title, id)
    }

    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        greetingMinor: 300,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        greetingsOn: true,
        releaseMinutes: 90,
        // This file is about the rows, not the cooldown, so it is as short as a venue can make it:
        // the DJ's undo minute, which 0 still waits (D209).
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    const [opened] = await rows(
      'select service_date::text as day from restro.song_nights where venue_id = $1',
      [world.venueId],
    )
    night = opened?.day as string
    expect(night).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // One request parks in a set of one, so every request these tests make stays `waiting`.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    const parked = await ask('park', 'Park')
    await confirmCard(world, parked, sessionOf('park'))
    const [park] = await rows('select status from restro.song_requests where id = $1', [parked])
    expect(park).toMatchObject({ status: 'with_dj' })
  }, 180_000)

  afterAll(async () => {
    if (world !== undefined) {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await world.close()
    }
    // The catalogue is a system table, so the world's own clean-up does not reach it, and the
    // requests that name these songs must go first - which `close` above has just done. Its pool
    // is closed with it, so this takes one of its own.
    if (songs.size > 0) {
      const owner = openOwnerPool()
      try {
        await owner.query('delete from restro.songs where id = any($1::text[])', [
          [...songs.values()],
        ])
      } finally {
        await owner.end()
      }
    }
  })

  it('makes two payment rows on one request when two guests ask for the same song', async () => {
    const requestId = await ask('ann', 'Two Rows')
    await accepted(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf('bob'),
        songRequestId: requestId,
        handleHash: handleOf('bob'),
      },
      guest(),
    )

    const [request] = await rows(
      `select supporters, amount_minor::int as amount, is_free
         from restro.song_requests where id = $1`,
      [requestId],
    )
    // The request's own price is what *one* guest pays; a second guest pays it again.
    expect(request).toMatchObject({ supporters: 2, amount: 500, is_free: false })

    const supports = await rows(
      `select guest_session_hash, amount_minor::int as amount, payment_id
         from restro.song_supports where song_request_id = $1 order by guest_session_hash`,
      [requestId],
    )
    expect(supports).toHaveLength(2)
    expect(supports.map((row) => row.amount)).toEqual([500, 500])

    const payments = await rows(
      `select id, kind, state, amount_minor::int as amount, table_id, sitting_id, reservation_id,
              handle_hash
         from restro.payments where song_request_id = $1`,
      [requestId],
    )
    // Two rows, each its own hold, each its own handle. Never one row with a bigger number.
    expect(payments).toHaveLength(2)
    for (const payment of payments) {
      expect(payment).toMatchObject({
        kind: 'song_request',
        state: 'priced',
        amount: 500,
        table_id: null,
        sitting_id: null,
        reservation_id: null,
      })
    }
    expect(new Set(payments.map((row) => row.handle_hash)).size).toBe(2)
    expect(new Set(supports.map((row) => row.payment_id))).toEqual(
      new Set(payments.map((row) => row.id)),
    )
  })

  it('captures a hold only after a play-mark whose undo window has closed', async () => {
    const requestId = await ask('cat', 'Capture')
    const [payment] = await rows('select id from restro.payments where song_request_id = $1', [
      requestId,
    ])
    const paymentId = payment?.id as string
    // The provider answered and the hold stands. SR-3 writes this; here it is set up by hand.
    await world.owner.query(`update restro.payments set state = 'held' where id = $1`, [paymentId])

    // Unmarked: nothing is due, so the capture is refused rather than silently skipped.
    expect(
      await run({ type: 'songs.capture_hold', paymentId, capturedMinor: 500 }, worker()),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })

    await accepted({ type: 'songs.mark_played', songRequestId: requestId }, person(djId))

    // Inside the DJ's undo window the money still waits: he may yet take the mark back.
    expect(
      await run({ type: 'songs.capture_hold', paymentId, capturedMinor: 500 }, worker()),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })

    // The window passes (the row's own clock, which is what the command reads).
    await world.owner.query(
      `update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1`,
      [requestId],
    )
    await accepted({ type: 'songs.capture_hold', paymentId, capturedMinor: 500 }, worker())
    const [settled] = await rows(
      `select state, captured_minor::int as captured, settled_at
         from restro.payments where id = $1`,
      [paymentId],
    )
    expect(settled).toMatchObject({ state: 'captured', captured: 500 })
    expect(settled?.settled_at).not.toBeNull()

    // What the capture tells the Log: what was taken and what was due, and no share of the hold
    // besides. A greeting is its own order, so nothing is ever held back for one and `details`
    // carries no `greetingMinor` (#1119, D203). The absence is read off the stored row rather
    // than off the source, so writing the key again fails here.
    const [line] = await rows(
      `select details::text as details from restro.log_entries
        where kind = 'song_request.money' and payment_id = $1 and to_state = 'captured'`,
      [paymentId],
    )
    const details = JSON.parse(String(line?.details)) as Record<string, unknown>
    expect(details).toMatchObject({ capturedMinor: 500, dueMinor: 500 })
    expect(details).not.toHaveProperty('greetingMinor')
  })

  it('writes the Log line that proves a hold stood, and reads it back per payment (#770)', async () => {
    const readMine = async (who: string) => {
      const read = await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf(who),
      })
      return read?.mine ?? []
    }
    const paymentOf = async (requestId: string) => {
      const [payment] = await rows(
        'select id, amount_minor::int as amount, currency from restro.payments where song_request_id = $1',
        [requestId],
      )
      await world.owner.query(`update restro.payments set state = 'awaiting_guest' where id = $1`, [
        payment?.id,
      ])
      return payment as { id: string; amount: number; currency: string }
    }

    // A hold that stood: the worker's check writes `held` and, in the same transaction, the Log
    // line `releaseOf` takes as its proof. If a later path sets `held` without it, every release
    // of that payment reads as nothing - so the line is pinned here.
    const heldRequest = await ask('hel', 'Held')
    const stood = await paymentOf(heldRequest)
    await accepted(
      {
        type: 'songs.hold_checked',
        paymentId: stood.id,
        reading: {
          ref: 'sim_held_ref',
          status: 'held',
          needsGuestAction: false,
          currency: stood.currency,
          amountMinor: stood.amount,
          heldMinor: stood.amount,
          capturedMinor: 0,
          captureBefore: null,
          threeDs: null,
          authorisationCode: null,
          cardKey: null,
        },
      },
      worker(),
    )
    const logged = await rows(
      `select kind, to_state, payment_id from restro.log_entries
        where song_request_id = $1 and kind = 'song_request.money' and to_state = 'held'`,
      [heldRequest],
    )
    expect(logged).toEqual([{ kind: 'song_request.money', to_state: 'held', payment_id: stood.id }])
    expect((await readMine('hel'))[0]).toMatchObject({ moneyState: 'held', moneyWasHeld: true })
    // Let go afterwards: it reads released, and the Log still says it stood.
    await accepted(
      { type: 'songs.release_hold', paymentId: stood.id, reason: 'not_played_in_time' },
      worker(),
    )
    expect((await readMine('hel'))[0]).toMatchObject({
      moneyState: 'released',
      moneyWasHeld: true,
    })

    // An abandoned card form: the same release step settles it `released`, and no hold ever stood.
    const quitRequest = await ask('qui', 'Quit')
    const quit = await paymentOf(quitRequest)
    await accepted(
      { type: 'songs.release_hold', paymentId: quit.id, reason: 'card_not_completed' },
      worker(),
    )
    expect((await readMine('qui'))[0]).toMatchObject({
      moneyState: 'released',
      moneyWasHeld: false,
    })
  })

  it("keeps each venue's requests its own: another tenant's scope reads none (RLS)", async () => {
    const requestId = await ask('hal', 'Tenancy')
    // Through the app role, where row-level security is on and forced: the same query twice, with
    // only the tenant it is scoped to changed. The second id is a well-formed tenant that is not
    // this one, so the row is there and the scope is what hides it.
    const read = async (tenantId: string) =>
      await withTenant(world.app, tenantId, async (tx) => {
        const found = await tx.execute<{ id: string }>(
          sql`select id from restro.song_requests where id = ${requestId}`,
        )
        return found.rows
      })
    expect(await read(world.tenantId)).toHaveLength(1)
    expect(await read(newId('tn'))).toHaveLength(0)
  })

  it("refuses a guest who sends another guest's request id with his own session", async () => {
    const requestId = await ask('ivy', 'Stranger')
    expect(
      await run(
        { type: 'song_request.withdraw', sessionHash: sessionOf('jon'), songRequestId: requestId },
        guest(),
      ),
    ).toMatchObject({ status: 'refused', code: 'not_supporting' })
  })

  it('gives the DJ his night and nothing else: `songs.queue` is its own key', async () => {
    const requestId = await ask('kim', 'Key')
    await confirmCard(world, requestId, sessionOf('kim'))
    await accepted(
      { type: 'songs.mark_not_played', songRequestId: requestId, reason: 'not_my_set' },
      person(djId),
    )
    // The settings are not his: the same account is refused for want of the key, not of a row.
    expect(await run({ type: 'song_settings.set', requestsOn: false }, person(djId))).toMatchObject(
      {
        status: 'refused',
        code: 'permission_denied',
      },
    )
    // The door is not his either: D171 gives it to whoever already holds the ordering pause.
    expect(await run({ type: 'songs.close_door' }, person(djId))).toMatchObject({
      status: 'refused',
      code: 'permission_denied',
    })
    // And the prices are the owner's, with his password behind them.
    expect(
      await run(
        {
          type: 'song_prices.set',
          requestMinor: 100,
          greetingMinor: 100,
        },
        person(djId),
      ),
    ).toMatchObject({ status: 'refused', code: 'permission_denied' })
  })

  it('tells a withdrawn, an unplayed, a released and a swept request apart in the Log', async () => {
    // Withdrawn: the only guest takes their ask back while it is still waiting (D165).
    const withdrawn = await ask('dan', 'Gone')
    await accepted(
      { type: 'song_request.withdraw', sessionHash: sessionOf('dan'), songRequestId: withdrawn },
      guest(),
    )

    // Not played: the DJ will not play it, with a reason from the fixed list (D167). This leg
    // was the standalone greeting's own refusal until D203, which gave a greeting the song's two
    // marks and left nothing to write `refused`: that status is history, and the Log's line for it
    // stays for the rows that carry it.
    const notPlayed = await ask('eve', 'Unplayed')
    await confirmCard(world, notPlayed, sessionOf('eve'))
    await accepted(
      { type: 'songs.mark_not_played', songRequestId: notPlayed, reason: 'not_my_set' },
      person(djId),
    )

    // Released: the ninety minutes ran out while the request was still waiting (D163).
    const released = await ask('fay', 'Late')
    await world.owner.query(
      `update restro.song_requests set release_by = now() - interval '1 minute' where id = $1`,
      [released],
    )
    await accepted({ type: 'songs.release_expired', serviceDate: night }, worker())

    // Swept: whatever is still waiting when the night ends (row 1.13). This closes the door, so it
    // is the last thing this file asks for.
    const swept = await ask('gus', 'End')
    await accepted({ type: 'song_night.sweep', serviceDate: night }, worker())

    const ids = [withdrawn, notPlayed, released, swept]
    const statuses = await rows(
      'select id, status from restro.song_requests where id = any($1::text[])',
      [ids],
    )
    const byId = new Map(statuses.map((row) => [row.id as string, row.status as string]))
    expect(byId.get(withdrawn)).toBe('withdrawn')
    expect(byId.get(notPlayed)).toBe('not_played')
    expect(byId.get(released)).toBe('released')
    expect(byId.get(swept)).toBe('swept')

    // Each is its own line in the Log, by its own `to_state`: the screen never has to guess.
    const log = await rows(
      `select song_request_id, to_state from restro.log_entries
        where song_request_id = any($1::text[]) and kind = 'song_request.status'`,
      [ids],
    )
    const statesOf = (id: string) =>
      log.filter((row) => row.song_request_id === id).map((row) => row.to_state)
    expect(statesOf(withdrawn)).toContain('withdrawn')
    expect(statesOf(notPlayed)).toContain('not_played')
    expect(statesOf(released)).toContain('released')
    expect(statesOf(swept)).toContain('swept')

    // A release is a release and never a refund: nothing taken, no refund row, no captured state.
    const money = await rows(
      `select to_state from restro.log_entries
        where song_request_id = any($1::text[]) and kind = 'song_request.money'`,
      [ids],
    )
    expect(money.every((row) => row.to_state !== 'captured')).toBe(true)
    const [refunds] = await rows(
      `select count(*)::int as n from restro.payment_refunds
        where payment_id in (select id from restro.payments where song_request_id = any($1::text[]))`,
      [ids],
    )
    expect(refunds).toMatchObject({ n: 0 })
    const [captured] = await rows(
      `select count(*)::int as n from restro.payments
        where song_request_id = any($1::text[]) and state = 'captured'`,
      [ids],
    )
    expect(captured).toMatchObject({ n: 0 })
  })

  it('refuses every song command of a venue that has the module off (D155, #461)', async () => {
    await prepareModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: false },
    })
    // The guest's ask and the DJ's tap, both refused before the door or the queue is read: a saved
    // link or a screen left open cannot work a module the venue switched off.
    expect(
      await run(
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf('after-the-switch'),
          songId: songs.get('End'),
          handleHash: handleOf('after-the-switch'),
        },
        guest(),
      ),
    ).toMatchObject({ status: 'refused', code: 'module_off' })
    expect(await run({ type: 'songs.open_door' }, person(ownerId))).toMatchObject({
      status: 'refused',
      code: 'module_off',
    })
    // The worker's own ticks are never refused by a switch: they finish what the night started.
    expect(
      await run({ type: 'songs.release_expired', serviceDate: night }, worker()),
    ).toMatchObject({
      status: 'accepted',
    })
  })
})
