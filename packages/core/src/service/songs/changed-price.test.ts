// A changed price for a song, a greeting or a join is confirmed first (#1480, D222 point 6), on a
// real Postgres as the restro_app role. Skipped without a database.
//
// The phone sends the amount its button showed. Restro works its own amount out and only compares:
// any difference, up or down, and between free and paid either way, writes nothing and answers
// `price_changed` with both amounts. What is charged is always Restro's own amount.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { confirmCard } from './test-cards'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Parked', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'] as const
type Title = (typeof TITLES)[number]

describe.skipIf(!hasDatabase)('a changed song price (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  const songs = new Map<Title, string>()

  const guest = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
  })
  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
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

  const prices = (requestMinor: number, greetingMinor: number | null = 300) =>
    accepted({ type: 'song_prices.set', requestMinor, greetingMinor }, staff())
  const clearPrices = () => accepted({ type: 'song_prices.clear' }, staff())

  const askCommand = (who: string, title: Title, over: Record<string, unknown> = {}) => ({
    type: 'song_request.ask',
    actionId: randomUUID(),
    sessionHash: sessionOf(who),
    songId: songs.get(title),
    handleHash: handleOf(who),
    ...over,
  })
  const joinCommand = (who: string, songRequestId: string, over: Record<string, unknown> = {}) => ({
    type: 'song_request.support',
    actionId: randomUUID(),
    sessionHash: sessionOf(who),
    songRequestId,
    handleHash: handleOf(who),
    ...over,
  })
  const greetCommand = (who: string, over: Record<string, unknown> = {}) => ({
    type: 'song_request.order_greeting',
    actionId: randomUUID(),
    sessionHash: sessionOf(who),
    greetingText: 'For the whole table',
    handleHash: handleOf(who),
    ...over,
  })

  /** Everything a send could have written at this venue, as one value to hold against itself. */
  const written = async () =>
    (
      await world.owner.query<Record<string, string>>(
        `select
           (select count(*) from restro.song_requests where venue_id = $1) as requests,
           (select count(*) from restro.song_supports where venue_id = $1) as supports,
           (select count(*) from restro.payments where venue_id = $1) as payments,
           (select count(*) from restro.log_entries where venue_id = $1) as log`,
        [world.venueId],
      )
    ).rows[0]

  /** The command is refused `price_changed` with both amounts, and leaves nothing behind. */
  const refusedAs = async (
    command: Record<string, unknown>,
    oldMinor: number,
    newMinor: number,
  ): Promise<void> => {
    const before = await written()
    expect(await run(command, guest())).toMatchObject({
      status: 'refused',
      code: 'price_changed',
      details: { oldMinor, newMinor, currency: 'EUR' },
    })
    expect(await written()).toEqual(before)
  }
  const amountOfRequest = async (id: unknown) =>
    (
      await world.owner.query<{ amount: number; free: boolean }>(
        'select amount_minor::int as amount, is_free as free from restro.song_requests where id = $1',
        [id],
      )
    ).rows[0]
  const amountOfJoin = async (id: string, who: string) =>
    (
      await world.owner.query<{ amount: number; free: boolean }>(
        `select amount_minor::int as amount, is_free as free from restro.song_supports
          where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    ).rows[0]

  beforeAll(async () => {
    world = await openServiceWorld('songs-changed-price')
    ownerId = await world.addUser('owner')
    await world.switchSongRequestsOn()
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
    await prices(500)
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        freeRequestsPerGuest: 20,
        greetingsOn: true,
        freeGreetingsOn: false,
      },
      staff(),
    )
    await accepted({ type: 'songs.open_door' }, staff())
    // One request parks in the awaiting set, so the ones below stay open to a join.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, staff())
    const parked = await accepted(askCommand('parker', 'Parked', { seenMinor: 500 }), guest())
    await confirmCard(world, parked.songRequestId as string, sessionOf('parker'))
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

  it('asks again on a new song request, up and down, and takes the amount confirmed', async () => {
    await prices(500)
    await refusedAs(askCommand('ann', 'One', { seenMinor: 400 }), 400, 500)
    await refusedAs(askCommand('ann', 'One', { seenMinor: 600 }), 600, 500)

    const taken = await accepted(askCommand('ann', 'One', { seenMinor: 500 }), guest())
    expect(await amountOfRequest(taken.songRequestId)).toEqual({ amount: 500, free: false })
  })

  it('asks again when the price moves once more before the guest confirms', async () => {
    await prices(500)
    await refusedAs(askCommand('boris', 'Two', { seenMinor: 400 }), 400, 500)
    await prices(700)
    await refusedAs(askCommand('boris', 'Two', { seenMinor: 500 }), 500, 700)
  })

  it('asks when a priced song became free, and when a free one got a price', async () => {
    await clearPrices()
    await refusedAs(askCommand('clara', 'Three', { seenMinor: 500 }), 500, 0)
    await prices(450)
    await refusedAs(askCommand('clara', 'Three', { seenMinor: 0 }), 0, 450)
  })

  it('leaves the free door free: nothing was ever shown to pay', async () => {
    await prices(500)
    const { handleHash: _handle, ...free } = askCommand('dimo', 'Four', {
      free: true,
      seenMinor: 0,
    })
    const taken = await accepted(free, guest())
    expect(await amountOfRequest(taken.songRequestId)).toEqual({ amount: 0, free: true })
  })

  it('answers a repeat of an accepted request as before, whatever the price is now', async () => {
    await prices(500)
    const command = askCommand('emil', 'Five', { seenMinor: 500 })
    const first = await accepted(command, guest())
    await prices(800)
    const before = await written()
    const again = await accepted(command, guest())
    expect(again.songRequestId).toBe(first.songRequestId)
    expect(await written()).toEqual(before)
  })

  it("compares a join with tonight's price, and the waiting request keeps its own", async () => {
    await prices(500)
    const waiting = (await accepted(askCommand('gabi', 'Six', { seenMinor: 500 }), guest()))
      .songRequestId as string
    await prices(900)
    await refusedAs(joinCommand('hari', waiting, { seenMinor: 500 }), 500, 900)
    await prices(300)
    await refusedAs(joinCommand('hari', waiting, { seenMinor: 900 }), 900, 300)
    await clearPrices()
    await refusedAs(joinCommand('hari', waiting, { seenMinor: 300 }), 300, 0)
    await prices(350)
    await refusedAs(joinCommand('hari', waiting, { seenMinor: 0 }), 0, 350)

    const command = joinCommand('hari', waiting, { seenMinor: 350 })
    await accepted(command, guest())
    expect(await amountOfJoin(waiting, 'hari')).toEqual({ amount: 350, free: false })
    expect(await amountOfRequest(waiting)).toEqual({ amount: 500, free: false })

    // The same tap again is the same join, at any later price.
    await prices(500)
    await accepted(command, guest())
  })

  it('compares an ask that lands on a waiting request as the join it is', async () => {
    await prices(500)
    const waiting = (await accepted(askCommand('ina', 'Seven', { seenMinor: 500 }), guest()))
      .songRequestId as string
    await prices(600)
    await refusedAs(askCommand('joro', 'Seven', { seenMinor: 500 }), 500, 600)
    const joined = await accepted(askCommand('joro', 'Seven', { seenMinor: 600 }), guest())
    expect(joined.songRequestId).toBe(waiting)
  })

  it('compares a greeting, up, down, and between free and paid', async () => {
    await prices(500, 300)
    await refusedAs(greetCommand('kalina', { seenMinor: 200 }), 200, 300)
    await refusedAs(greetCommand('kalina', { seenMinor: 400 }), 400, 300)
    await refusedAs(greetCommand('kalina', { seenMinor: 0 }), 0, 300)
    await accepted({ type: 'song_settings.set', freeGreetingsOn: true }, staff())
    await prices(500, null)
    await refusedAs(greetCommand('kalina', { seenMinor: 300 }), 300, 0)

    const { handleHash: _handle, ...free } = greetCommand('kalina', { seenMinor: 0 })
    await accepted(free, guest())
    await accepted({ type: 'song_settings.set', freeGreetingsOn: false }, staff())
  })

  it('catches the second of two phones that read the old price', async () => {
    await prices(500)
    const first = askCommand('lili', 'Eight', { seenMinor: 500 })
    await accepted(first, guest())
    await prices(550)
    await refusedAs(
      joinCommand('marin', (await accepted(first, guest())).songRequestId as string, {
        seenMinor: 500,
      }),
      500,
      550,
    )
  })

  it('refuses a page that sends no amount, on every one of them', async () => {
    await prices(500, 300)
    const waiting = (await accepted(askCommand('nina', 'Two', { seenMinor: 500 }), guest()))
      .songRequestId as string
    const before = await written()
    for (const command of [
      askCommand('ognyan', 'Three'),
      joinCommand('ognyan', waiting),
      greetCommand('ognyan'),
    ]) {
      expect(await run(command, guest()), String(command.type)).toMatchObject({
        status: 'refused',
        code: 'page_outdated',
      })
    }
    expect(await written()).toEqual(before)
  })

  it('takes money only as whole minor units', async () => {
    for (const seenMinor of [5.5, -1, '500']) {
      expect(await run(askCommand('petya', 'Three', { seenMinor }), guest())).toMatchObject({
        status: 'refused',
        code: 'invalid_command',
      })
    }
  })
})
