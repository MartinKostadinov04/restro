// The backing behind an attachment (#1086, D203 on D166): a guest may ask for a greeting to be
// read with a song of **their own**, which means one they asked for or joined and have not taken
// back. Their session alone does not say that: it stays on the request after the backing behind it
// has gone, and `withdrawSongRequest` takes an asker's backing back by the same command a joiner
// uses. So an asker whose own backing is withdrawn while the song lives on somebody else's is no
// more its guest than a joiner who has left, and the attachment is refused for both by the same
// name — the refusal says nothing about whose song it now is.
//
// On a real Postgres, skipped without a database (`DATABASE_URL_OWNER`): the state this is about
// is a withdrawn `song_supports` row under a request that is still waiting, which only the write
// path can make.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Alpha', 'Bravo'] as const

describe.skipIf(!hasDatabase)('an attachment and its backing (as the restro_app role)', () => {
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
  const askSong = async (who: string, title: string) =>
    (
      await accepted(
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf(who),
          songId: songs.get(title),
          handleHash: handleOf(who),
        },
        guest(),
      )
    ).songRequestId as string
  const greetingOrder = (who: string, attachedToId: string) => ({
    type: 'song_request.order_greeting',
    actionId: randomUUID(),
    sessionHash: sessionOf(who),
    greetingText: 'Happy birthday Ana, love from the third floor',
    handleHash: handleOf(who),
    attachedToId,
  })
  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

  beforeAll(async () => {
    world = await openServiceWorld('songs-attachment-backing')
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
        [id, `ref-${id}`, title],
      )
      songs.set(title, id)
    }
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        // The greeting's price and switch are the ones every version of this command has read, so
        // nothing here turns on #1086's own collapse of the pairs beside them: what this file is
        // about is the backing behind an attachment and nothing else.
        tiedGreetingMinor: null,
        freeGreetingMinor: 300,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeStandingGreetingsOn: true,
        sameSongMinutes: 0,
        releaseMinutes: 90,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // A set of one, so the second song of the night stays in the queue: a request with the DJ
    // cannot be taken back at all (D163, row 1.15), and the state this file is about is a
    // withdrawal under a request that is still waiting.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(djId))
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

  it('refuses the asker an attachment to a song they have taken their own backing off', async () => {
    // One song fills the set, so the next one waits in the queue where a backing may be withdrawn.
    await askSong('ana', 'Alpha')
    const song = await askSong('ana', 'Bravo')
    const joined = await askSong('boyan', 'Bravo')
    expect(joined).toBe(song)

    await accepted(
      { type: 'song_request.withdraw', sessionHash: sessionOf('ana'), songRequestId: song },
      guest(),
    )
    // The song lives on the other guest's backing: still waiting, still unsettled, so nothing but
    // the withdrawn backing has changed.
    const [row] = await rows(
      `select r.status, r.settled_at, s.withdrawn_at
         from restro.song_requests r
         join restro.song_supports s
           on s.song_request_id = r.id and s.guest_session_hash = $2
        where r.id = $1`,
      [song, sessionOf('ana')],
    )
    expect(row).toMatchObject({ status: 'waiting', settled_at: null })
    expect(row?.withdrawn_at).not.toBeNull()

    // Before #1086's fix this was taken: the asker's branch read their session and never asked
    // whether their backing still stood.
    expect(await run(greetingOrder('ana', song), guest())).toMatchObject({
      status: 'refused',
      code: 'attachment_not_yours',
    })
    // And the guest whose backing does stand may still name it, so the refusal above is the
    // withdrawal's and not a blanket one.
    expect(await run(greetingOrder('boyan', song), guest())).toMatchObject({ status: 'accepted' })
  })
})
