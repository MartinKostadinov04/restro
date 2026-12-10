// A refused tied greeting sent again on its standing hold (ticket #734; D185, D169): on a real
// Postgres, as the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every
// integration test of this folder is.
//
// What it pins:
// 1. the re-send on a request still in the queue: the words change, the greeting waits again, the
//    DJ's `toAnswer` list holds it again by construction, and the song's place, its payment and its
//    hold are exactly as they were;
// 2. it writes no payment row and no hold;
// 3. it is refused by name once the request is with the DJ, and a second re-send is refused by
//    name, each in the service and not only on the screen;
// 4. a re-sent greeting answered by the DJ settles on its song's marker, the whole amount taken.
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

const TITLES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'] as const
const WORDS = 'Happy birthday Ana, love from the third floor'
const NEW_WORDS = 'Happy birthday Ana, from the second floor'

describe.skipIf(!hasDatabase)('a refused tied greeting sent again (as the restro_app role)', () => {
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
  const resend = (who: string, id: string, text: string) =>
    run(
      {
        type: 'song_request.resend_greeting',
        sessionHash: sessionOf(who),
        songRequestId: id,
        greetingText: text,
      },
      guest(),
    )
  const readQueue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-resend' },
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
  /** Everything the re-send must leave alone: the song's place, its hold and its money rows. */
  async function standing(who: string, id: string) {
    const [request] = await rows(
      `select status, amount_minor::int as amount, release_by, supporters, settled_at
         from restro.song_requests where id = $1`,
      [id],
    )
    const payments = await rows(
      `select id, state, amount_minor::int as amount, updated_at
         from restro.payments where song_request_id = $1 order by id`,
      [id],
    )
    const holds = await rows(
      `select id, state from restro.payment_holds
        where payment_id in (select id from restro.payments where song_request_id = $1) order by id`,
      [id],
    )
    const supports = await rows(
      `select amount_minor::int as amount, greeting_minor::int as greeting, payment_id
         from restro.song_supports where song_request_id = $1`,
      [id],
    )
    const place = (await guestRead(who)).mine.find((row) => row.id === id)?.place ?? null
    return JSON.parse(JSON.stringify({ request, payments, holds, supports, place }))
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-greeting-resend')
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

  it('re-sends on the standing hold, once, and leaves the place, the hold and the money alone', async () => {
    // A set of one, so a refused greeting's song stays in the queue behind the song in the set.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(djId))
    const inSet = await askSong('xavi', 'Alpha')
    const id = await askSong('yara', 'Bravo', WORDS)
    expect((await readQueue()).set.map((row) => row.id)).toEqual([inSet])
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    expect((await readQueue()).toAnswer.map((row) => row.id)).not.toContain(id)

    const before = await standing('yara', id)
    expect(before.request.status).toBe('waiting')
    expect(before.place).toBe(1)
    expect(before.supports[0]).toMatchObject({ amount: 800, greeting: 300 })

    // Another guest cannot send it, and it reads as no request of his.
    expect(await resend('zed', id, NEW_WORDS)).toMatchObject({
      status: 'refused',
      code: 'request_missing',
    })

    expect(
      await accepted(
        {
          type: 'song_request.resend_greeting',
          sessionHash: sessionOf('yara'),
          songRequestId: id,
          greetingText: NEW_WORDS,
        },
        guest(),
      ),
    ).toMatchObject({ songRequestId: id, greetingState: 'waiting' })

    const [after] = await rows(
      `select greeting_text, greeting_state, greeting_by, greeting_at, greeting_resent
         from restro.song_requests where id = $1`,
      [id],
    )
    expect(after).toEqual({
      greeting_text: NEW_WORDS,
      greeting_state: 'waiting',
      greeting_by: null,
      greeting_at: null,
      greeting_resent: true,
    })
    // The money, the hold and the place: untouched, row for row. No payment row and no hold was
    // written, and the one payment is the same row it was, not even updated.
    expect(await standing('yara', id)).toEqual(before)

    // It sits in the DJ's list of greetings to answer again, by construction (no DJ-screen work).
    expect((await readQueue()).toAnswer.map((row) => row.id)).toContain(id)
    expect((await guestRead('yara')).mine.find((row) => row.id === id)).toMatchObject({
      greeting: 'waiting',
      greetingResent: true,
    })

    // The words are in no Log entry.
    const log = await rows(`select * from restro.log_entries where song_request_id = $1`, [id])
    expect(JSON.stringify(log)).not.toContain('second floor')
    expect(
      log.some(
        (row) =>
          row.kind === 'song_request.greeting' &&
          row.from_state === 'refused' &&
          row.to_state === 'waiting',
      ),
    ).toBe(true)

    // A repeat of the same tap (a lost answer) is the same answer and writes nothing more.
    expect(await resend('yara', id, NEW_WORDS)).toMatchObject({
      status: 'accepted',
      details: { repeated: true },
    })
    // Other words while the first re-send waits are refused: the DJ has not answered.
    expect(await resend('yara', id, 'Something else')).toMatchObject({
      status: 'refused',
      code: 'greeting_unanswered',
    })

    // The DJ refuses again, and the second refusal is final: a second re-send is refused by name.
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    expect(await resend('yara', id, 'A third try')).toMatchObject({
      status: 'refused',
      code: 'greeting_resend_used',
    })
    const final = await standing('yara', id)
    expect(final.payments).toEqual(before.payments)
    expect(final.holds).toEqual(before.holds)
    expect(final.place).toBe(before.place)
    const [kept] = await rows('select greeting_text from restro.song_requests where id = $1', [id])
    expect(kept?.greeting_text).toBe(NEW_WORDS)
    // The other ending is pinned too: refused twice, the song played takes the song's price alone
    // and the greeting's share is let go (approved, below, takes the whole 800).
    const refusedTwice = {
      status: 'played' as const,
      markedAt: new Date(Date.now() - MARK_UNDO_MS - 1000),
      greetingState: 'refused' as const,
    }
    const heldSupport = {
      withdrawnAt: null,
      amountMinor: final.supports[0].amount as number,
      greetingMinor: final.supports[0].greeting as number,
      // The asker's own row: their greeting is the request's, so the row carries no state of its
      // own and the request's is what decides their hold (D200).
      greetingState: null,
    }
    expect(songCaptureMinor(refusedTwice, heldSupport)).toBe(500)
  })

  it('a re-sent greeting the DJ approves settles on its song’s marker, the whole amount taken', async () => {
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(djId))
    const id = await askSong('dan', 'Delta', WORDS)
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    expect(await resend('dan', id, NEW_WORDS)).toMatchObject({ status: 'accepted' })
    // Pinned on purpose: the DJ's `toAnswer` list is the only thing that puts his eyes back on the
    // new words. If it ever gains a filter that drops a re-sent greeting, the song hangs on
    // `greeting_unanswered` and its hold lapses, while the rest of the suite stays green.
    expect((await readQueue()).toAnswer.map((row) => row.id)).toContain(id)
    // It cannot be marked played on a refusal's say-so: the new words need the DJ's answer (#527).
    expect(await run({ type: 'songs.mark_played', songRequestId: id }, person(djId))).toMatchObject(
      { status: 'refused', code: 'greeting_unanswered' },
    )
    await accepted({ type: 'songs.approve_greeting', songRequestId: id }, person(djId))
    // Free the set, so the approved request is brought in, then mark it played.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 5 }, person(djId))
    expect((await readQueue()).set.map((row) => row.id)).toContain(id)
    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))

    const [request] = await rows(
      `select status, greeting_state from restro.song_requests where id = $1`,
      [id],
    )
    expect(request).toMatchObject({ status: 'played', greeting_state: 'approved' })
    const [support] = await rows(
      `select amount_minor::int as amount, greeting_minor::int as greeting, withdrawn_at
         from restro.song_supports where song_request_id = $1`,
      [id],
    )
    const asRow = {
      status: 'played' as const,
      markedAt: new Date(Date.now() - MARK_UNDO_MS - 1000),
      greetingState: 'approved' as const,
    }
    const held = { withdrawnAt: null, amountMinor: 800, greetingMinor: 300, greetingState: null }
    expect(support).toMatchObject({ amount: 800, greeting: 300 })
    // The greeting was approved in the end, so nothing is left behind: the hold's whole amount.
    expect(songCaptureMinor(asRow, held)).toBe(800)
    expect(songPaymentStep(asRow, held, new Date())).toBe('capture')
  })

  it('refuses a re-send once the request is with the DJ, by name, and changes nothing', async () => {
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 5 }, person(djId))
    const id = await askSong('cleo', 'Charlie', WORDS)
    await accepted({ type: 'songs.refuse_greeting', songRequestId: id }, person(djId))
    // With room in the set, the refused request is brought in: it is with the DJ now.
    expect((await readQueue()).set.map((row) => row.id)).toContain(id)
    const before = await standing('cleo', id)
    expect(before.request.status).toBe('with_dj')

    expect(await resend('cleo', id, NEW_WORDS)).toMatchObject({
      status: 'refused',
      code: 'greeting_with_dj',
    })
    expect(await standing('cleo', id)).toEqual(before)
    const [kept] = await rows(
      'select greeting_text, greeting_state, greeting_resent from restro.song_requests where id = $1',
      [id],
    )
    expect(kept).toEqual({
      greeting_text: WORDS,
      greeting_state: 'refused',
      greeting_resent: false,
    })
    // The song is still in the DJ's set and still playable.
    expect((await readQueue()).set.map((row) => row.id)).toContain(id)
  })

  it('refuses a re-send of an approved greeting and of a free-standing one', async () => {
    // A full set, so the approved request stays in the queue and the greeting's own state is the
    // refusal (once it is with the DJ, that guard answers first).
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(djId))
    const approved = await askSong('fern', 'Echo', WORDS)
    await accepted({ type: 'songs.approve_greeting', songRequestId: approved }, person(djId))
    expect(await resend('fern', approved, NEW_WORDS)).toMatchObject({
      status: 'refused',
      code: 'greeting_answered',
    })
    const alone = (
      await accepted(
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf('gia'),
          greetingText: WORDS,
          handleHash: handleOf('gia'),
        },
        guest(),
      )
    ).songRequestId as string
    await accepted({ type: 'songs.refuse_greeting', songRequestId: alone }, person(djId))
    expect(await resend('gia', alone, NEW_WORDS)).toMatchObject({
      status: 'refused',
      code: 'request_settled',
    })
  })
})
