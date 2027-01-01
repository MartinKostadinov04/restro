// A song night opened just before the venue's usual day end (07:00) is still tonight's after that
// minute (#1495): the world moves the end away from the clock before a test opens the door.
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test is.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'

/** In Sofia, ten seconds before 07:00 and ten seconds after it. */
const BEFORE = new Date('2027-01-10T04:59:50Z')
const AFTER = new Date('2027-01-10T05:00:10Z')

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

describe.skipIf(!hasDatabase)('a song night across the change of day', () => {
  let world: ServiceWorld
  let songId: string

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: BEFORE })
    world = await openServiceWorld('songs-day-end')
    songId = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $1, 'A Song', 'A Band', 'restro', 'system', 'test-seed')`,
      [songId],
    )
  })

  afterAll(async () => {
    vi.useRealTimers()
    await world?.close()
  })

  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const { result } = await applyService(world.app, command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
  }

  it('still takes a request after 07:00', async () => {
    const ownerId = await world.addUser('owner')
    const owner: ServiceContext = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor: { kind: 'user', userId: ownerId, sessionId: 'sess-day-end' },
      jobId: `staff-${randomUUID()}`,
      signedInAt: new Date(),
    }
    await world.switchSongRequestsOn()
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        greetingsOn: false,
        freeRequestsOn: true,
        releaseMinutes: 90,
        sameSongMinutes: 0,
      },
      owner,
    )
    await accepted({ type: 'songs.open_door' }, owner)

    vi.setSystemTime(AFTER)
    await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: hash('session'),
        songId,
        // A free ask: its button shows no amount.
        seenMinor: 0,
        handleHash: hash('handle'),
      },
      {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'guest',
        actor: { kind: 'guest' },
        jobId: `guest-${randomUUID()}`,
      },
    )
  })
})
