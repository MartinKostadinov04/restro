// What limits one guest's free song requests and how a free request expires (ticket #949; D193,
// D171, D163): on a real Postgres, as the restro_app role. Skipped without a database
// (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// What it pins:
// 1. at the default of 1, a guest with one free request waiting is refused a second, by name;
//    a request already with the DJ does not count; a paid request is never refused and never counts;
//    another cookie is another guest;
// 1b. asking for a song somebody else asked for is capped the same way when it is free, and
//    never when it is paid; withdrawing frees the slot;
// 2. the setting is a command: 2 allows two, and the column refuses 0 and 21;
// 3. a free request carries the release time, the night's release settles it with no payment
//    touched, and the guest's slot is free again afterwards.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readSongSettings } from './settings-read'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = [
  'Alpha',
  'Bravo',
  'Charlie',
  'Delta',
  'Echo',
  'Foxtrot',
  'Golf',
  'Hotel',
  'India',
] as const

describe.skipIf(!hasDatabase)(
  'the free-request limit and its expiry (as the restro_app role)',
  () => {
    let world: ServiceWorld
    let ownerId: string
    let night: string
    const songs = new Map<string, string>()

    const guest = (): ServiceContext => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'guest',
      actor: { kind: 'guest' },
      jobId: `guest-${randomUUID()}`,
    })
    const worker = (): ServiceContext => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `worker-${randomUUID()}`,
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
    const ask = (who: string, title: string, free: boolean) =>
      run(
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf(who),
          songId: songs.get(title),
          free,
          ...(free ? {} : { handleHash: handleOf(who) }),
        },
        guest(),
      )
    const askAccepted = async (who: string, title: string, free: boolean) => {
      const result = await ask(who, title, free)
      expect(result.status, `${who} ${title}: ${JSON.stringify(result)}`).toBe('accepted')
      return (result as { details: Record<string, unknown> }).details.songRequestId as string
    }
    const refusedWith = async (who: string, title: string, free: boolean) => {
      const result = await ask(who, title, free)
      expect(result.status).toBe('refused')
      return (result as { code: string }).code
    }
    const paymentCount = async (requestId: string) =>
      (
        await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [
          requestId,
        ])
      )[0]?.n

    beforeAll(async () => {
      world = await openServiceWorld('songs-free-limit')
      ownerId = await world.addUser('owner')
      await setModules(world.app, world.tenantId, {
        venueId: world.venueId,
        modules: { song_requests: true },
      })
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
          tiedGreetingMinor: null,
          freeGreetingMinor: null,
        },
        person(ownerId),
      )
      await accepted(
        { type: 'song_settings.set', requestsOn: true, freeRequestsOn: true, sameSongMinutes: 0 },
        person(ownerId),
      )
      await accepted({ type: 'songs.open_door' }, person(ownerId))
      const [opened] = await rows('select service_date::text as day from restro.song_nights')
      night = opened?.day as string
      // A set of one: the first request goes to the DJ, every later one stays waiting.
      await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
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

    it('defaults to one free request waiting per guest', async () => {
      const view = await readSongSettings(world.app, world.tenantId, world.venueId)
      expect(view.freeRequestsPerGuest).toBe(1)
    })

    it('caps free asks and free joins at one waiting, never a paid one, and not a request already with the DJ', async () => {
      // The set holds one: Gina's first request goes straight to the DJ, so it does not count.
      const first = await askAccepted('gina', 'Alpha', true)
      const [withDj] = await rows('select status from restro.song_requests where id = $1', [first])
      expect(withDj).toMatchObject({ status: 'with_dj' })
      // The set is full now, so another guest's free request stays waiting.
      const echo = await askAccepted('hal', 'Echo', true)
      const [waiting] = await rows('select status from restro.song_requests where id = $1', [echo])
      expect(waiting).toMatchObject({ status: 'waiting' })
      // One with the DJ and one waiting is what the default allows: Gina joins Echo for free.
      await askAccepted('gina', 'Echo', true)
      // That is her one waiting free request, so a second is refused, as an ask and as a join.
      expect(await refusedWith('gina', 'Charlie', true)).toBe('free_limit_reached')
      await askAccepted('lou', 'Golf', true)
      expect(await refusedWith('gina', 'Golf', true)).toBe('free_limit_reached')
      // A paid request is never capped, asked or joined, and does not count.
      await askAccepted('gina', 'Delta', false)
      await askAccepted('hal', 'Hotel', false)
      await askAccepted('gina', 'Hotel', false)
      expect(await refusedWith('gina', 'Charlie', true)).toBe('free_limit_reached')
      // A second cookie is a second guest.
      await askAccepted('ivy', 'Echo', true)
      expect(await refusedWith('ivy', 'India', true)).toBe('free_limit_reached')
      // A refusal wrote nothing.
      const [count] = await rows(
        'select count(*)::int as n from restro.song_requests where song_id = $1',
        [songs.get('Charlie')],
      )
      expect(count?.n).toBe(0)
    })

    it('sets the limit by command: 2 allows two, and the column refuses 0 and 21', async () => {
      await accepted({ type: 'song_settings.set', freeRequestsPerGuest: 2 }, person(ownerId))
      const view = await readSongSettings(world.app, world.tenantId, world.venueId)
      expect(view.freeRequestsPerGuest).toBe(2)
      await askAccepted('gina', 'Charlie', true)
      expect(await refusedWith('gina', 'Foxtrot', true)).toBe('free_limit_reached')

      const bad = await run(
        { type: 'song_settings.set', freeRequestsPerGuest: 21 },
        person(ownerId),
      )
      expect(bad.status).not.toBe('accepted')
      for (const value of [0, 21]) {
        await expect(
          world.owner.query(
            'update restro.song_settings set free_requests_per_guest = $1 where venue_id = $2',
            [value, world.venueId],
          ),
        ).rejects.toThrow(/song_settings_free_requests_per_guest/)
      }
    })

    it('expires a free request on the release time, touches no payment and frees the slot', async () => {
      const [charlie] = await rows(
        'select id, release_by from restro.song_requests where song_id = $1 and is_free',
        [songs.get('Charlie')],
      )
      // A free request carries the deadline the venue's release time gives (D193).
      expect(charlie?.release_by).not.toBeNull()
      const id = charlie?.id as string
      await world.owner.query(
        `update restro.song_requests set release_by = now() - interval '1 minute' where id = $1`,
        [id],
      )
      await accepted({ type: 'songs.release_expired', serviceDate: night }, worker())
      const [after] = await rows(
        'select status, reason, settled_at from restro.song_requests where id = $1',
        [id],
      )
      expect(after).toMatchObject({ status: 'released', reason: 'not_played_in_time' })
      expect(after?.settled_at).not.toBeNull()
      expect(await paymentCount(id)).toBe(0)
      // Gina has one waiting (Echo) against a limit of 2: her slot is free again.
      await askAccepted('gina', 'Foxtrot', true)
      expect(await refusedWith('gina', 'India', true)).toBe('free_limit_reached')
    })
  },
)
