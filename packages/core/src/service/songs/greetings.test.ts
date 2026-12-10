// Greetings on a real Postgres (ticket #527; D169, decision log rows 1.4 and 1.23): the two kinds,
// what each does to the DJ's set and queue, what a refusal releases, and what a guest and the Log
// are shown. Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this
// folder is.
//
// The ticket's acceptance, one test each:
// 1. a refused greeting on a played song: the song captured, the greeting released, both in the
//    Log, the guest told which;
// 2. a free-standing greeting never enters the song queue or the awaiting-play set;
// 3. no greeting text reaches any screen in the room before the DJ's.
// And the money the guest is shown equals the money held (#735), and a second ask on a greeting is
// refused by name and holds nobody's money (#748).
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { readSongQueue } from './read'
import { MARK_UNDO_MS, songCaptureMinor, songPaymentStep } from './rows'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Alpha', 'Bravo', 'Charlie'] as const
const WORDS = 'Happy birthday Ana, love from the third floor'

describe.skipIf(!hasDatabase)('greetings (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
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

  const readQueue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-greetings' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }
  const guestRead = async (who: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    if (read === null) throw new Error('no venue')
    return read
  }

  async function askSong(who: string, title: string, greeting?: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: songs.get(title),
        handleHash: handleOf(who),
        ...(greeting === undefined ? {} : { greetingText: greeting }),
      },
      guest(),
    )
    return details.songRequestId as string
  }
  async function askGreeting(who: string, text: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        greetingText: text,
        handleHash: handleOf(who),
      },
      guest(),
    )
    return details.songRequestId as string
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-greetings')
    ownerId = await world.addUser('owner')
    await setModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue', 'ordering.pause'], djId)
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
        [id, `ref-${id}`, title],
      )
      songs.set(title, id)
    }
    // Three different prices, so that a figure counted twice can never match by coincidence.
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
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 5 }, person(djId))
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

  it('a greeting on its own never enters the awaiting-play set or the song queue', async () => {
    const id = await askGreeting('solo', WORDS)
    // It waits for the DJ's eyes on its own list; nothing of the songs' numbers moved.
    let read = await readQueue()
    expect(read.toAnswer.map((row) => row.id)).toContain(id)
    expect(read.greetings).toEqual([])
    expect(read.waiting).toBe(0)

    await accepted({ type: 'songs.approve_greeting', songRequestId: id }, person(djId))
    // A song asked afterwards fills the set; the greeting still does not.
    const songId = await askSong('amy', 'Alpha')
    read = await readQueue()
    expect(read.greetings.map((row) => row.id)).toEqual([id])
    expect(read.set.map((row) => row.id)).toEqual([songId])
    expect(read.queue).toEqual([])
    expect(read.waiting).toBe(1)
    expect(read.set.some((row) => row.kind === 'greeting')).toBe(false)

    const [inSet] = await rows(
      'select count(*)::int as n from restro.song_awaiting where song_request_id = $1',
      [id],
    )
    expect(inSet?.n).toBe(0)
    const [request] = await rows('select status from restro.song_requests where id = $1', [id])
    expect(request?.status).toBe('waiting')

    // The guest is told how many greetings are ahead of his, and he has no place in a queue.
    const mine = (await guestRead('solo')).mine.find((row) => row.id === id)
    expect(mine).toMatchObject({ kind: 'greeting', place: null, ahead: 0, greeting: 'approved' })

    // Reading it out is the DJ's one tap, and it ends the request without an awaiting-play row.
    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    read = await readQueue()
    expect(read.greetings).toEqual([])
    expect(read.played).toBe(0)
  })

  it('refuses a play-mark while the greeting has not been through the DJ’s eyes', async () => {
    const id = await askGreeting('early', 'Hello from the bar')
    const result = await run({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    expect(result).toMatchObject({ status: 'refused', code: 'greeting_unanswered' })
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
  })

  it('a refused greeting on a played song: the song captured, the greeting released, both told', async () => {
    const id = await askSong('bea', 'Bravo', WORDS)
    // The song waits out of the set while its greeting does; the DJ's eyes come first.
    expect((await readQueue()).toAnswer.map((row) => row.id)).toContain(id)
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))

    const [request] = await rows(
      `select status, greeting_state, marked_at, settled_at from restro.song_requests where id = $1`,
      [id],
    )
    expect(request).toMatchObject({ status: 'played', greeting_state: 'refused' })
    const [support] = await rows(
      `select amount_minor::int as amount, greeting_minor::int as greeting, withdrawn_at
         from restro.song_supports where song_request_id = $1`,
      [id],
    )
    // 500 for the song and 300 for the greeting are held together.
    expect(support).toMatchObject({ amount: 800, greeting: 300 })

    const asRow = {
      status: 'played' as const,
      markedAt: new Date(Date.now() - MARK_UNDO_MS - 1000),
      greetingState: 'refused' as const,
    }
    const heldSupport = {
      withdrawnAt: null,
      amountMinor: 800,
      greetingMinor: 300,
      greetingState: null,
    }
    // Once the undo has run out, the worker takes the song's price and nothing of the greeting's:
    // the rest of the hold is let go at the provider.
    expect(songCaptureMinor(asRow, heldSupport)).toBe(500)
    expect(songPaymentStep(asRow, heldSupport, new Date())).toBe('capture')

    // Both are in the Log, as two lines, and the greeting's words are in neither.
    const log = await rows(
      `select kind, to_state, details::text as details from restro.log_entries
        where song_request_id = $1`,
      [id],
    )
    expect(
      log.some((row) => row.kind === 'song_request.greeting' && row.to_state === 'refused'),
    ).toBe(true)
    expect(log.some((row) => row.kind === 'song_request.status' && row.to_state === 'played')).toBe(
      true,
    )
    expect(JSON.stringify(log)).not.toContain('Ana')

    // The guest is told which: his song played, his greeting was refused.
    const mine = (await guestRead('bea')).mine.find((row) => row.id === id)
    expect(mine).toMatchObject({ status: 'played', greeting: 'refused' })
  })

  it('a song the DJ will not play releases the greeting with it', async () => {
    const id = await askSong('cal', 'Charlie', WORDS)
    await accepted({ type: 'songs.approve_greeting', songRequestId: id }, person(djId))
    await accepted(
      { type: 'songs.mark_not_played', songRequestId: id, reason: 'not_my_set' },
      person(djId),
    )
    const [request] = await rows(
      'select status, greeting_state, marked_at from restro.song_requests where id = $1',
      [id],
    )
    expect(request?.status).toBe('not_played')
    const step = songPaymentStep(
      { status: 'not_played', markedAt: null, greetingState: 'approved' },
      { withdrawnAt: null, amountMinor: 800, greetingMinor: 300, greetingState: null },
      new Date(),
    )
    expect(step).toBe('release')
  })

  it('a free-standing greeting refused is released whole and ends', async () => {
    const id = await askGreeting('dee', WORDS)
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    const [request] = await rows('select status, reason from restro.song_requests where id = $1', [
      id,
    ])
    expect(request).toMatchObject({ status: 'refused', reason: 'greeting_refused' })
    const read = await readQueue()
    expect(read.toAnswer.map((row) => row.id)).not.toContain(id)
    const mine = (await guestRead('dee')).mine.find((row) => row.id === id)
    expect(mine).toMatchObject({ kind: 'greeting', greeting: 'refused', status: 'refused' })
  })

  it('shows a guest the amount held, once, for a song with a greeting and for one on its own', async () => {
    const tied = await askSong('eve', 'Bravo', 'Hi from Eve')
    const alone = await askGreeting('eve', 'Another from Eve')
    const read = await guestRead('eve')
    for (const [id, held] of [
      [tied, 800],
      [alone, 400],
    ] as const) {
      const shown = read.mine.find((row) => row.id === id)?.amountMinor
      const [payment] = await rows(
        'select amount_minor::int as amount from restro.payments where song_request_id = $1',
        [id],
      )
      expect(shown).toBe(held)
      expect(shown).toBe(payment?.amount)
    }
  })

  it('refuses a second ask on a free-standing greeting and opens no payment row for it (#748)', async () => {
    const id = await askGreeting('gus', 'Words from Gus')
    const supporterAction = randomUUID()
    const result = await run(
      {
        type: 'song_request.support',
        actionId: supporterAction,
        sessionHash: sessionOf('hugo'),
        songRequestId: id,
        handleHash: handleOf('hugo'),
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'not_supportable' })

    // The point of the ticket: nothing of the second guest's money is held for a place that does
    // not exist. The asker's own hold is the only payment row this greeting ever had, and nothing
    // carries the refused `song_supports` row's action id.
    const held = await rows(
      'select id, action_id from restro.payments where song_request_id = $1',
      [id],
    )
    expect(held).toHaveLength(1)
    expect(held.map((row) => row.action_id)).not.toContain(supporterAction)
    // No `song_supports` row for them either, and the count the DJ orders by never moved.
    const supports = await rows(
      'select guest_session_hash from restro.song_supports where song_request_id = $1',
      [id],
    )
    expect(supports.map((row) => row.guest_session_hash)).toEqual([sessionOf('gus')])
    const [request] = await rows('select supporters from restro.song_requests where id = $1', [id])
    expect(request?.supporters).toBe(1)

    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
  })

  it('shows no greeting text to anyone but the DJ: not to the guest, not in the Log, not to a role without the queue', async () => {
    const id = await askGreeting('fay', 'Secret words for Fay')
    // The guest's own read carries a state and no words at all.
    expect(JSON.stringify(await guestRead('fay'))).not.toContain('Secret words')
    // The DJ's screen is the one place the words show.
    const read = await readQueue()
    expect(read.toAnswer.find((row) => row.id === id)?.greetingText).toBe('Secret words for Fay')
    // The Log, the venue's other screen, holds the request's id and state and never the words.
    const log = await rows(`select * from restro.log_entries where song_request_id = $1`, [id])
    expect(JSON.stringify(log)).not.toContain('Secret words')
    // A waiter's account reads nothing of the queue.
    const waiterId = await world.addUser('staff')
    await world.addStaff(['tables.open_close', 'ordering.pause'], waiterId)
    const refused = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: waiterId, sessionId: 'sess-waiter' },
    })
    expect(refused).toEqual({ ok: false, code: 'permission_denied' })
  })
})
