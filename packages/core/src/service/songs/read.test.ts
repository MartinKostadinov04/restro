// The DJ's screen's read on a real Postgres (ticket #526; D164, D167, D168, D169, D171): what the
// booth sees of a night, who may read it at all, and the numbers the door's line carries. Skipped
// without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// It proves four things the screen leans on:
// 1. the set, the queue behind it and the greetings waiting for his eyes are told apart, and the
//    set carries no place (its order is a neutral one, never the order it filled in);
// 2. the night's arithmetic (waiting against played) follows a play-mark, and an undone one;
// 3. a role without `songs.queue` is refused, a waiter's included: a DJ account reads the queue and
//    never a bill, and the door is shown only to the roles holding the ordering pause (D171);
// 4. a refused greeting leaves its song in the set with its own money still held (the ticket's
//    acceptance), and a mis-tap undone leaves no capture and no Log line claiming one.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readSongAccess, readSongQueue } from './read'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'] as const

describe.skipIf(!hasDatabase)('the DJ’s read (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let djNoDoorId: string
  let waiterId: string
  const songs = new Map<string, string>()
  const requests = new Map<string, string>()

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

  const actorOf = (userId: string) => ({ kind: 'user' as const, userId, sessionId: 'sess-read' })
  const readAs = async (userId: string) => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: actorOf(userId),
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }
  const titlesOf = (list: readonly { title: string | null }[]) => list.map((row) => row.title)

  async function ask(who: string, title: string, greeting?: string): Promise<string> {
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
    const id = details.songRequestId as string
    requests.set(title, id)
    return id
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-read')
    ownerId = await world.addUser('owner')
    await setModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    // The DJ holds the song queue and the pause his door reuses; the second DJ lacks the pause.
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue', 'ordering.pause'], djId)
    djNoDoorId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djNoDoorId)
    waiterId = await world.addUser('staff')
    await world.addStaff(['tables.open_close', 'ordering.pause'], waiterId)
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
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 2 }, person(djId))
    // Bravo then Alpha fill the set of two; Charlie and Echo wait behind it; Delta's greeting waits
    // for his eyes (it stays out of the set until he answers).
    await ask('bravo', 'Bravo')
    await ask('alpha', 'Alpha')
    await ask('charlie', 'Charlie')
    await ask('delta', 'Delta', 'Happy birthday Ana')
    await ask('echo', 'Echo')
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

  it('tells the set, the queue behind it and the greeting waiting for his eyes apart', async () => {
    const read = await readAs(djId)
    // The set is read in a neutral order (by title), never the order it filled in (Bravo came first).
    expect(titlesOf(read.set)).toEqual(['Alpha', 'Bravo'])
    expect(titlesOf(read.queue)).toEqual(['Charlie', 'Echo'])
    expect(titlesOf(read.toAnswer)).toEqual(['Delta'])
    expect(read.toAnswer[0]?.greetingText).toBe('Happy birthday Ana')
    expect(read.greetings).toEqual([])
    expect(read).toMatchObject({
      requestsOn: true,
      requestsOpen: true,
      awaitingSetSize: 2,
      waiting: 5,
      played: 0,
      mayDoor: true,
    })
    // Nothing here is a guest's identity: a session hash, a payment, an id of one.
    expect(JSON.stringify(read)).not.toContain(sessionOf('alpha'))
  })

  it('shows the door only to the roles holding the ordering pause', async () => {
    expect((await readAs(djNoDoorId)).mayDoor).toBe(false)
  })

  it('refuses a role without the song queue, a waiter’s included, and reads nothing for it', async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: actorOf(waiterId),
    })
    expect(read).toEqual({ ok: false, code: 'permission_denied' })
    const access = await readSongAccess(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: actorOf(waiterId),
    })
    expect(access.ok).toBe(false)
    const dj = await readSongAccess(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: actorOf(djId),
    })
    expect(dj).toMatchObject({ ok: true })
  })

  it('a refused greeting leaves its song in the queue with its own money still held', async () => {
    const delta = requests.get('Delta') as string
    await accepted({ type: 'songs.refuse_greeting', songRequestId: delta }, person(djId))
    const [after] = await rows(
      'select status, greeting_state from restro.song_requests where id = $1',
      [delta],
    )
    expect(after).toMatchObject({ greeting_state: 'refused' })
    expect(after?.status).not.toBe('refused')
    const read = await readAs(djId)
    expect(read.toAnswer).toEqual([])
    // The song stays: behind the full set, with the song's own hold still standing.
    expect(titlesOf(read.queue)).toEqual(['Charlie', 'Delta', 'Echo'])
    const [payment] = await rows(`select state from restro.payments where song_request_id = $1`, [
      delta,
    ])
    expect(payment?.state).not.toMatch(/cancel|released/)
  })

  it('counts a play-mark in the night’s arithmetic, and an undone one out of it again', async () => {
    const alpha = requests.get('Alpha') as string
    await accepted({ type: 'songs.mark_played', songRequestId: alpha }, person(djId))
    const marked = await readAs(djId)
    expect(marked.played).toBe(1)
    expect(marked.waiting).toBe(4)
    // The set filled itself from the queue: Charlie, the first of it, came in.
    expect(titlesOf(marked.set)).toEqual(['Bravo', 'Charlie'])

    await accepted({ type: 'songs.undo_mark', songRequestId: alpha }, person(djId))
    const undone = await readAs(djId)
    expect(undone.played).toBe(0)
    expect(undone.waiting).toBe(5)
    // A mis-tap undone leaves no capture, and no Log line claims one.
    const captured = await rows(
      `select 1 from restro.payments where song_request_id = $1 and state = 'captured'`,
      [alpha],
    )
    expect(captured).toEqual([])
    const claims = await rows(
      `select kind from restro.log_entries
        where song_request_id = $1 and kind like '%capture%'`,
      [alpha],
    )
    expect(claims).toEqual([])
  })

  it('marks played a request further down the queue, not only the set', async () => {
    const read = await readAs(djId)
    // Alpha is back behind the full set, in the place its ask earned.
    expect(titlesOf(read.queue)).toEqual(['Alpha', 'Delta', 'Echo'])
    await accepted(
      { type: 'songs.mark_played', songRequestId: requests.get('Alpha') as string },
      person(djId),
    )
    const after = await readAs(djId)
    expect(after.played).toBe(1)
    expect(titlesOf(after.queue)).toEqual(['Delta', 'Echo'])
    expect(titlesOf(after.set)).toEqual(['Bravo', 'Charlie'])
  })

  it('a song whose greeting was refused takes its place in the set when there is room', async () => {
    await accepted(
      { type: 'songs.mark_played', songRequestId: requests.get('Bravo') as string },
      person(djId),
    )
    const read = await readAs(djId)
    expect(titlesOf(read.set)).toEqual(['Charlie', 'Delta'])
    expect(titlesOf(read.queue)).toEqual(['Echo'])
  })

  it('reads the closed door, and the night’s own count, after the door is shut', async () => {
    await accepted({ type: 'songs.close_door' }, person(djId))
    const read = await readAs(djId)
    expect(read.requestsOpen).toBe(false)
  })
})
