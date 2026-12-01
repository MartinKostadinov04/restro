// Popularity, not bidding, on a real Postgres (ticket #528, SR-8; decision log rows 1.3, 1.5,
// 1.10; D162 point 5, D164, D166). The three things the ticket asks to be proved against the
// database rather than in memory:
//
// 1. **The order counts distinct guests** - not payment rows and not money. One song is touched by
//    three guests, one of whom pays twice and one of whom takes his support back: it ends with more
//    payment rows and more money than a song behind two fewer, and still stands below the song
//    three different guests stand behind.
// 2. **A support that loses its race takes no money.** Two taps of the same guest's button are run
//    at the same time, and the request's night row is every song command's first lock, so the
//    second one reads the first one's support and refuses: one hold, never two. A support of a
//    request that has already left is refused the same way, with no payment row behind it.
// 3. **A request already with the DJ does not move** while the queue below it reorders (D164: the
//    awaiting-play set has no order inside it, and nothing may pull a request back out of it).
//
// The set is sized to one and one request parks in it, so every request these tests make stays
// `waiting`, the one state a guest may support or withdraw from. Skipped without a database
// (`DATABASE_URL_OWNER`), as every integration test of this folder is.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readSongQueue } from './read'

/** A session hash as the guest page sends one: the sha-256 of its cookie, never the cookie. */
const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')

/** A payment handle's hash, which the guest's page mints for its own card form (D127 2.2). */
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Park', 'Guests', 'Three', 'Settled', 'Race', 'Lower', 'Upper']

describe.skipIf(!hasDatabase)('popularity, not bidding (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let parked: string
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
    signedInAt: new Date(),
    via: 'tonight',
  })

  const run = async (command: Record<string, unknown>, context: ServiceContext) =>
    (await applyService(world.app, command, context)).result

  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = await run(command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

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
    return details.songRequestId as string
  }

  const support = async (who: string, songRequestId: string) =>
    await run(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songRequestId,
        handleHash: handleOf(who),
      },
      guest(),
    )

  const withdraw = async (who: string, songRequestId: string) =>
    await accepted(
      { type: 'song_request.withdraw', sessionHash: sessionOf(who), songRequestId },
      guest(),
    )

  /** What the request's own row says, which is what the queue is ordered by. */
  const supportersOf = async (songRequestId: string) => {
    const [row] = await rows('select supporters from restro.song_requests where id = $1', [
      songRequestId,
    ])
    return row?.supporters as number
  }

  /** Every payment row behind a request, and the money they add up to (rule 8: minor units). */
  const moneyOf = async (songRequestId: string) => {
    const [row] = await rows(
      `select count(*)::int as rows, coalesce(sum(amount_minor), 0)::int as total
         from restro.payments where song_request_id = $1`,
      [songRequestId],
    )
    return { rows: row?.rows as number, total: row?.total as number }
  }

  const readQueue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-popularity' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-popularity')
    ownerId = await world.addUser('owner')
    await setModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djId)
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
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
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        tiedGreetingsOn: true,
        freeStandingGreetingsOn: true,
        releaseMinutes: 90,
        // The cooldown is not what this file is about, and a venue may set it to nothing (D171).
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    parked = await ask('park', 'Park')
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

  it('counts distinct guests, not payment rows and not money', async () => {
    // Three guests touch this one. Bob pays twice (he takes his support back and stands behind it
    // again, each time his own hold), and Cid takes his back and stays away.
    const richer = await ask('ann', 'Guests')
    expect((await support('bob', richer)).status).toBe('accepted')
    await withdraw('bob', richer)
    expect((await support('bob', richer)).status).toBe('accepted')
    expect((await support('cid', richer)).status).toBe('accepted')
    await withdraw('cid', richer)

    // Two guests stand behind it: Ann, who asked, and Bob. Four holds were opened along the way.
    expect(await supportersOf(richer)).toBe(2)
    const rich = await moneyOf(richer)
    expect(rich).toEqual({ rows: 4, total: 2000 })
    const supports = await rows(
      `select guest_session_hash, withdrawn_at from restro.song_supports
         where song_request_id = $1`,
      [richer],
    )
    expect(supports).toHaveLength(3)
    expect(supports.filter((row) => row.withdrawn_at === null)).toHaveLength(2)

    // Three different guests behind this one, asked later, with less money and fewer rows behind it.
    const popular = await ask('dee', 'Three')
    expect((await support('eli', popular)).status).toBe('accepted')
    expect((await support('fay', popular)).status).toBe('accepted')
    expect(await supportersOf(popular)).toBe(3)
    const poor = await moneyOf(popular)
    expect(poor).toEqual({ rows: 3, total: 1500 })
    expect(poor.total).toBeLessThan(rich.total)
    expect(poor.rows).toBeLessThan(rich.rows)

    // And it is the one in front: guests, not money, and not how many times a card was charged.
    const queue = (await readQueue()).queue.map((row) => row.id)
    expect(queue.indexOf(popular)).toBeLessThan(queue.indexOf(richer))
    expect(queue.indexOf(popular)).toBeGreaterThanOrEqual(0)
  })

  it('takes no money from a support that loses its race: two taps at once open one hold', async () => {
    const requestId = await ask('gus', 'Race')
    const before = await moneyOf(requestId)

    // Both taps are in flight together. The night's row is the first lock of every song command, so
    // the one that gets there second reads the first one's support and refuses it.
    const both = await Promise.all([support('hal', requestId), support('hal', requestId)])
    const codes = both.map((result) =>
      result.status === 'accepted' ? 'accepted' : (result as { code: string }).code,
    )
    expect(codes.filter((code) => code === 'accepted')).toHaveLength(1)
    expect(codes.filter((code) => code === 'already_supporting')).toHaveLength(1)

    // One guest, one hold. Whichever side won, the other took nothing.
    const after = await moneyOf(requestId)
    expect(after.rows).toBe(before.rows + 1)
    expect(after.total).toBe(before.total + 500)
    expect(await supportersOf(requestId)).toBe(2)
    const mine = await rows(
      `select payment_id, withdrawn_at from restro.song_supports
         where song_request_id = $1 and guest_session_hash = $2`,
      [requestId, sessionOf('hal')],
    )
    expect(mine).toHaveLength(1)
    expect(mine[0]?.withdrawn_at).toBeNull()
  })

  it('takes no money for a support of a request that has already left', async () => {
    const gone = await ask('ivy', 'Settled')
    await withdraw('ivy', gone)
    const [row] = await rows('select status, settled_at from restro.song_requests where id = $1', [
      gone,
    ])
    expect(row?.status).toBe('withdrawn')
    expect(row?.settled_at).not.toBeNull()
    const before = await moneyOf(gone)

    const refused = await support('jon', gone)
    expect(refused).toMatchObject({ status: 'refused', code: 'request_settled' })
    // Nothing was written: no hold, and no support row to release later.
    expect(await moneyOf(gone)).toEqual(before)
    const supports = await rows(
      'select 1 from restro.song_supports where song_request_id = $1 and guest_session_hash = $2',
      [gone, sessionOf('jon')],
    )
    expect(supports).toEqual([])
  })

  it('leaves a request with the DJ where it is while the queue below it reorders (D164)', async () => {
    const lower = await ask('kim', 'Lower')
    const upper = await ask('lee', 'Upper')
    // Asked later and behind, until two more guests stand behind it.
    let read = await readQueue()
    expect(read.queue.map((row) => row.id).indexOf(lower)).toBeLessThan(
      read.queue.map((row) => row.id).indexOf(upper),
    )
    expect(read.set.map((row) => row.id)).toEqual([parked])

    expect((await support('mia', upper)).status).toBe('accepted')
    expect((await support('nel', upper)).status).toBe('accepted')

    read = await readQueue()
    const ids = read.queue.map((row) => row.id)
    expect(ids.indexOf(upper)).toBeLessThan(ids.indexOf(lower))
    // The set is untouched: the request with the DJ neither moved nor came back out of it, and the
    // queue the guests read never contains it.
    expect(read.set.map((row) => row.id)).toEqual([parked])
    expect(ids).not.toContain(parked)
    const [park] = await rows('select status from restro.song_requests where id = $1', [parked])
    expect(park).toMatchObject({ status: 'with_dj' })
  })
})
