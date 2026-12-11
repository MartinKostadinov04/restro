// One greeting price, read off the two columns D169's two kinds of greeting left (#1086, D204).
// A greeting is one order now (D203), a venue has one switch and one price for it (D204, "Yes, one
// price"), and #1089 is the migration that leaves one column of each pair. Until it lands, every
// reader takes greetings on either switch, prices them from the tied column first, and gives them
// away on either no-charge switch — so the scenarios below are the ones a careless read gets
// wrong: a venue that has only the tied switch on is told greetings are off, a venue with both
// prices set is charged the standalone one, and a priced venue that left the greeting's price
// empty has its greetings refused while its own switch says to give them away.
//
// On a real Postgres, skipped without a database (`DATABASE_URL_OWNER`), as every integration test
// of this folder is: the price a greeting is written at is what the stored row says, not what a
// function returns.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

/** The three figures of this file, far enough apart that none can be mistaken for another. */
const REQUEST_MINOR = 500
const TIED_MINOR = 300
const STANDALONE_MINOR = 200

describe.skipIf(!hasDatabase)('one greeting price (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let songId: string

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
  const amountOf = async (requestId: string) => {
    const read = await world.owner.query(
      'select amount_minor::int as amount from restro.song_requests where id = $1',
      [requestId],
    )
    return (read.rows[0] as { amount: number } | undefined)?.amount
  }
  /** What this guest's phone is quoted for a greeting. */
  const quotedOf = async (who: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    if (read === null) throw new Error('no venue')
    return {
      offered: read.freeStandingGreetings,
      minor: read.price?.freeGreetingMinor ?? null,
      givenAway: read.freeStandaloneGreetings,
    }
  }

  const setPrices = async (tied: number | null, standalone: number | null) =>
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: REQUEST_MINOR,
        tiedGreetingMinor: tied,
        freeGreetingMinor: standalone,
      },
      person(ownerId),
    )
  const setSwitches = async (tied: boolean, standing: boolean) =>
    await accepted(
      { type: 'song_settings.set', tiedGreetingsOn: tied, freeStandingGreetingsOn: standing },
      person(ownerId),
    )

  beforeAll(async () => {
    world = await openServiceWorld('songs-one-greeting-price')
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
    songId = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Alpha', 'A Band', 'restro', 'system', 'test-seed')`,
      [songId, `ref-${songId}`],
    )
    await accepted(
      { type: 'song_settings.set', requestsOn: true, sameSongMinutes: 0 },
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
    if (songId !== undefined) {
      const owner = openOwnerPool()
      try {
        await owner.query('delete from restro.songs where id = $1', [songId])
      } finally {
        await owner.end()
      }
    }
  })

  it('takes a greeting at the tied price from a venue that has only the tied switch on', async () => {
    await setSwitches(true, false)
    await setPrices(TIED_MINOR, null)

    // The phone is offered a greeting and quoted the tied price: one switch, one price.
    expect(await quotedOf('ana')).toEqual({ offered: true, minor: TIED_MINOR, givenAway: false })
    const details = await accepted(
      {
        type: 'song_request.order_greeting',
        actionId: randomUUID(),
        sessionHash: sessionOf('ana'),
        greetingText: 'Happy birthday Ana, love from the third floor',
        handleHash: handleOf('ana'),
      },
      guest(),
    )
    // And the order is written at the price the phone quoted. Before #1086's fix this venue was
    // refused `greetings_off`: the one switch it has on was not the one the command read.
    expect(await amountOf(details.songRequestId as string)).toBe(TIED_MINOR)
  })

  it('charges the tied price, not the standalone one, where the venue has set both', async () => {
    await setSwitches(true, true)
    await setPrices(TIED_MINOR, STANDALONE_MINOR)
    expect(await quotedOf('boyan')).toEqual({ offered: true, minor: TIED_MINOR, givenAway: false })

    // A guest naming a song of their own with the greeting (D203's dropdown), which is the order
    // the surviving price is the tied one for: it is what such a guest is quoted today (D204).
    const song = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('boyan'),
        songId,
        handleHash: handleOf('boyan'),
      },
      guest(),
    )
    const greeting = await accepted(
      {
        type: 'song_request.order_greeting',
        actionId: randomUUID(),
        sessionHash: sessionOf('boyan'),
        greetingText: 'Words for Boyan',
        handleHash: handleOf('boyan'),
        attachedToId: song.songRequestId as string,
      },
      guest(),
    )
    // Before #1086's fix the standalone price was charged here, and the song's own price is read
    // back beside it so a figure that moved to the wrong row cannot pass.
    expect(await amountOf(greeting.songRequestId as string)).toBe(TIED_MINOR)
    expect(await amountOf(song.songRequestId as string)).toBe(REQUEST_MINOR)
  })

  it('gives a greeting away at a priced venue that has set no greeting price', async () => {
    await setSwitches(true, false)
    await setPrices(null, null)
    // The venue charges for a song and has left the greeting's price empty, which is the only
    // state where the no-charge switch decides anything: with no price the choice is between
    // giving the greeting away and refusing it, never charging for it. Here the switch that is on
    // is the one D169 gave the tied kind, and D203 merged the kinds (D204), so it answers.
    await accepted(
      {
        type: 'song_settings.set',
        freeTiedGreetingsOn: true,
        freeStandaloneGreetingsOn: false,
      },
      person(ownerId),
    )
    expect(await quotedOf('vera')).toEqual({ offered: true, minor: null, givenAway: true })

    const details = await accepted(
      {
        type: 'song_request.order_greeting',
        actionId: randomUUID(),
        sessionHash: sessionOf('vera'),
        greetingText: 'Words for Vera, from the bar',
        handleHash: handleOf('vera'),
      },
      guest(),
    )
    // Written at nothing, with no payment behind it. Before #1086's fix this venue was refused
    // `free_greeting_not_allowed`: the switch it had on was not the one the command read.
    expect(await amountOf(details.songRequestId as string)).toBe(0)

    // And with neither switch on, the same venue refuses the greeting rather than giving it away:
    // saying nothing is saying no (D196).
    await accepted({ type: 'song_settings.set', freeTiedGreetingsOn: false }, person(ownerId))
    expect(await quotedOf('vera')).toEqual({ offered: true, minor: null, givenAway: false })
    expect(
      await run(
        {
          type: 'song_request.order_greeting',
          actionId: randomUUID(),
          sessionHash: sessionOf('vera'),
          greetingText: 'More words for Vera',
          handleHash: handleOf('vera'),
        },
        guest(),
      ),
    ).toMatchObject({ status: 'refused', code: 'free_greeting_not_allowed' })
  })
})
