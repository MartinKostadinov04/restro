// A join takes tonight's price (#1012, D197), on a real Postgres as the restro_app role. Skipped
// without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// **What D197 decided.** A guest who asks for a song somebody else already asked for is charged
// the venue's price as it stands when they tap, never the amount frozen on the request they join.
// The guest who asked first is not re-priced: their own amount is already held or taken and does
// not move (D162 point 4, D196). Nothing new is published per row. The kind of the join is still
// the row's (D196) — a free row takes a free join — with one consequence D197 spells out: at a
// venue that has since cleared its price there is nothing to take, so a join on a paid row is
// free.
//
// **Why this file exists.** The implementation drifted from D166 silently, when prices became
// rows: `addSupport` read the amount off the request it was joining, so a venue that re-priced
// mid-night charged two guests of one song two different amounts — the bidding D166 was written to
// forbid, arrived at by accident, and shown on no screen. Nothing failed, because no test ever
// moved the price between the ask and the join. That is what every test below does, and it is the
// thing that stops the drift recurring:
//
// 1. the price is **raised** after the first ask, and the joiner pays the new one — in the same
//    test, the request row and the first asker's own row still hold the original;
// 2. the price is **lowered**, so no assertion can pass by reading a maximum;
// 3. the **currency** comes from the current price row and not from the request's frozen copy;
// 4. a **free row** still takes a free join at a priced venue (D196), with no payment, no payment
//    handle asked for, and one of this guest's free allowance spent;
// 5. at a venue that has **cleared its price**, a join on a paid row is free (D197's lead's call),
//    and the row it joins stays paid.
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

/** One song per request these tests make, so no ask ever lands on another test's request. */
const TITLES = ['Parked', 'Risen', 'Fallen', 'Steady', 'Given', 'Spare', 'Cleared'] as const

describe.skipIf(!hasDatabase)('the price a join is charged (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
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

  const settings = async (over: Record<string, unknown>) =>
    await accepted({ type: 'song_settings.set', ...over }, person(ownerId))

  /**
   * The venue pricing its requests. Every test below sets or clears the price it starts from, so
   * none of them reads a state the test above it left behind.
   */
  const setPrice = async (requestMinor: number) =>
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor,
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      },
      person(ownerId),
    )
  const clearPrice = async () => await accepted({ type: 'song_prices.clear' }, person(ownerId))

  /** The first ask: paid with a handle hash the guest's own card form minted (D127 2.2), or free. */
  const ask = async (who: string, title: string, over: Record<string, unknown> = {}) => {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: songs.get(title),
        ...(over.free === true ? {} : { handleHash: handleOf(who) }),
        ...over,
      },
      guest(),
    )
    return details.songRequestId as string
  }
  /** The join: a second guest asking for a song already waiting (D166), with their own payment. */
  const join = (who: string, songRequestId: string, over: Record<string, unknown> = {}) =>
    run(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songRequestId,
        ...over,
      },
      guest(),
    )
  const joinAccepted = async (
    who: string,
    songRequestId: string,
    over: Record<string, unknown> = {},
  ) => {
    const result = await join(who, songRequestId, over)
    expect(result.status, `${who} joins: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select is_free, amount_minor::int as amount_minor, currency, supporters
         from restro.song_requests where id = $1`,
        [id],
      )
    )[0]
  const supportRow = async (id: string, who: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, greeting_minor::int as greeting_minor,
                payment_id
         from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0]
  /** The payment row opened for one guest's ask, reached through their own `song_supports` row. */
  const paymentRow = async (id: string, who: string) =>
    (
      await rows(
        `select p.amount_minor::int as amount_minor, p.currency, p.state
           from restro.payments p
           join restro.song_supports s
             on s.tenant_id = p.tenant_id and s.payment_id = p.id
          where s.song_request_id = $1 and s.guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0]
  const paymentCount = async (id: string) =>
    (
      await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [id])
    )[0]?.n
  const currentPrice = async () =>
    (
      await rows(
        `select id, request_minor::int as request_minor, currency
           from restro.song_prices where venue_id = $1 and ended_at is null`,
        [world.venueId],
      )
    )[0]

  beforeAll(async () => {
    world = await openServiceWorld('songs-join-price')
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
    await setPrice(500)
    // The second door open throughout, so the free-row test has a free row to make at a venue that
    // has a price (D196, #992); the cap is wide except where a test narrows it on purpose.
    await settings({ requestsOn: true, freeRequestsOn: true, freeRequestsPerGuest: 20 })
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // One request parks in the awaiting set, so every request these tests make stays `waiting` —
    // the state a guest may add their ask to.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    await ask('parker', 'Parked')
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

  // **The case the ticket exists for**, and the case that proves nobody is re-priced behind it.
  // The joiner's `song_supports` row and their payment both carry the new price; the request row
  // and the first asker's own row carry the one the night started at.
  it('charges a join the price the venue has raised to, and re-prices nobody', async () => {
    await setPrice(500)
    const risen = await ask('ann', 'Risen')
    await setPrice(900)

    await joinAccepted('bob', risen, { handleHash: handleOf('bob') })

    // The joiner pays tonight's price, on their row and in the money that was asked for.
    expect(await supportRow(risen, 'bob')).toMatchObject({
      is_free: false,
      amount_minor: 900,
      greeting_minor: 0,
    })
    expect(await paymentRow(risen, 'bob')).toMatchObject({
      amount_minor: 900,
      currency: 'EUR',
      state: 'priced',
    })

    // And nobody behind them moves (D162 point 4, D196): the request keeps what it was asked at,
    // and so does the guest who asked for it.
    expect(await requestRow(risen)).toMatchObject({
      is_free: false,
      amount_minor: 500,
      currency: 'EUR',
      supporters: 2,
    })
    expect(await supportRow(risen, 'ann')).toMatchObject({ is_free: false, amount_minor: 500 })
    expect(await paymentRow(risen, 'ann')).toMatchObject({ amount_minor: 500, currency: 'EUR' })
  })

  // The other direction, so no assertion above can be passing by reading the larger of the two.
  it('charges a join the price the venue has lowered to', async () => {
    await setPrice(500)
    const fallen = await ask('clara', 'Fallen')
    await setPrice(200)

    await joinAccepted('dimo', fallen, { handleHash: handleOf('dimo') })

    expect(await supportRow(fallen, 'dimo')).toMatchObject({ is_free: false, amount_minor: 200 })
    expect(await paymentRow(fallen, 'dimo')).toMatchObject({ amount_minor: 200 })
    // Unmoved, as above: the first asker is not re-priced downwards either.
    expect(await requestRow(fallen)).toMatchObject({ amount_minor: 500 })
    expect(await supportRow(fallen, 'clara')).toMatchObject({ amount_minor: 500 })
  })

  // The currency is read from the same place the amount is. The current price row is given one the
  // request's frozen copy does not have, so one assertion says both which place it came from and
  // which it did not.
  it('takes the currency from the current price row and not from the request', async () => {
    await setPrice(500)
    const steady = await ask('elena', 'Steady')
    const priced = await currentPrice()
    await world.owner.query(`update restro.song_prices set currency = 'BGN' where id = $1`, [
      priced?.id,
    ])

    await joinAccepted('filip', steady, { handleHash: handleOf('filip') })

    expect(await paymentRow(steady, 'filip')).toMatchObject({ amount_minor: 500, currency: 'BGN' })
    // The request still holds the currency it was asked in, which the join did not read.
    expect(await requestRow(steady)).toMatchObject({ currency: 'EUR' })
  })

  // **The kind is the row's, not the price's** (D196): a free row takes a free join even where the
  // venue has a price. No payment, no payment handle asked for — and it spends one of this guest's
  // free requests, which is what the cap of one here is for (D193).
  it('takes a free join on a free row at a priced venue, and spends a free request', async () => {
    await setPrice(500)
    await settings({ freeRequestsPerGuest: 1 })
    const given = await ask('gabi', 'Given', { free: true })

    const details = await joinAccepted('nora', given)
    expect(details).toMatchObject({ free: true })

    expect(await supportRow(given, 'nora')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    expect(await paymentCount(given)).toBe(0)
    // Their one free request is now spent on this join, so their own next free ask is refused.
    const spare = await run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('nora'),
        songId: songs.get('Spare'),
        free: true,
      },
      guest(),
    )
    expect(spare).toMatchObject({ status: 'refused', code: 'free_limit_reached' })
    await settings({ freeRequestsPerGuest: 20 })
  })

  // **D197's lead's call.** Tonight's price is the thing being charged, and tonight there is none,
  // so there is nothing to take: the join is free. The row it joins stays paid and keeps its own
  // amount, so it keeps its place in the paid block (D193) with nothing added to its total.
  it('takes a join on a paid row free where the venue has cleared its price', async () => {
    await setPrice(500)
    const cleared = await ask('hris', 'Cleared')
    await clearPrice()

    // No handle is sent, and none is asked for: a free join opens no payment.
    const details = await joinAccepted('ivan', cleared)
    expect(details).toMatchObject({ free: true })

    expect(await supportRow(cleared, 'ivan')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    // The first asker's payment and no other: the join opened none.
    expect(await paymentCount(cleared)).toBe(1)
    expect(await requestRow(cleared)).toMatchObject({
      is_free: false,
      amount_minor: 500,
      supporters: 2,
    })
  })
})
