// The same-card rule on a real Postgres (#747 part B; D166, D163, D162). A `song_supports` row
// whose card is already behind the same request tonight - the asker's own, or another
// `song_supports` row's - does not count: its hold is let go with its own reason, `same_card`, and
// nothing is taken.
//
// The cards here are `cardKey`s a test writes by hand into the provider's reading, the way
// `sim-pay` gives one (`guest.pay(ref, card)`). They are never taken from the recorded Stripe
// fixtures: the recorder's scrubber turns every fingerprint into the one word `scrubbed`, so two
// recorded payments would compare equal and a test written on them would prove nothing.
//
// The four limits Martin approved with the rule are each in one place below, as tests of what the
// guard does *not* do: a null key never matches (a free `song_supports` row, a key without Payment
// Methods Read), and a different card is never caught.
//
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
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

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

describe.skipIf(!hasDatabase)('the same card behind one request (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let night: string
  const songIds: string[] = []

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

  async function freshSong(): Promise<string> {
    const id = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`, `${id} Song`],
    )
    songIds.push(id)
    return id
  }

  /** A new request by this guest, on a song no other test of this file uses. */
  async function ask(who: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: await freshSong(),
        handleHash: handleOf(who),
      },
      guest(),
    )
    return details.songRequestId as string
  }

  async function support(who: string, songRequestId: string) {
    await accepted(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songRequestId,
        handleHash: handleOf(who),
      },
      guest(),
    )
  }

  /** This guest's own payment on a request, taken to the card form's step (`awaiting_guest`). */
  async function atTheForm(who: string, songRequestId: string) {
    const [payment] = await rows(
      `select p.id, p.amount_minor::int as amount, p.currency
         from restro.song_supports s
         join restro.payments p on p.tenant_id = s.tenant_id and p.id = s.payment_id
        where s.song_request_id = $1 and s.guest_session_hash = $2`,
      [songRequestId, sessionOf(who)],
    )
    await world.owner.query(
      `update restro.payments set state = 'awaiting_guest', provider_payment_ref = $2 where id = $1`,
      [payment?.id, `sim_${randomUUID().replaceAll('-', '')}`],
    )
    return payment as { id: string; amount: number; currency: string }
  }

  /** The worker's check reading this guest's hold as standing on `cardKey` (null: no key). */
  async function checked(who: string, songRequestId: string, cardKey: string | null) {
    const payment = await atTheForm(who, songRequestId)
    return await checkedPayment(payment, cardKey)
  }

  async function checkedPayment(
    payment: { id: string; amount: number; currency: string },
    cardKey: string | null,
  ) {
    const [stored] = await rows(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [payment.id],
    )
    return await accepted(
      {
        type: 'songs.hold_checked',
        paymentId: payment.id,
        reading: {
          ref: stored?.ref,
          status: 'held',
          needsGuestAction: false,
          currency: payment.currency,
          amountMinor: payment.amount,
          heldMinor: payment.amount,
          capturedMinor: 0,
          captureBefore: null,
          threeDs: null,
          authorisationCode: null,
          cardKey,
        },
      },
      worker(),
    )
  }

  const paymentOf = async (who: string, songRequestId: string) => {
    const [row] = await rows(
      `select p.id, p.state, p.reason
         from restro.song_supports s
         join restro.payments p on p.tenant_id = s.tenant_id and p.id = s.payment_id
        where s.song_request_id = $1 and s.guest_session_hash = $2`,
      [songRequestId, sessionOf(who)],
    )
    return row as { id: string; state: string; reason: string | null }
  }

  const queue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-same-card' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-same-card')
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
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        greetingMinor: 300,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        greetingsOn: true,
        freeRequestsOn: true,
        releaseMinutes: 90,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    const [opened] = await rows('select service_date::text as day from restro.song_nights')
    night = opened?.day as string
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    // One request parks in a set of one, so every request below stays `waiting`.
    await ask('park')
  }, 180_000)

  afterAll(async () => {
    if (world !== undefined) {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await world.close()
    }
    if (songIds.length > 0) {
      const owner = openOwnerPool()
      try {
        await owner.query('delete from restro.songs where id = any($1::text[])', [songIds])
      } finally {
        await owner.end()
      }
    }
  })

  it('does not count a second ask on the same card, lets its hold go with its own reason, and refunds nothing', async () => {
    const request = await ask('own1')
    await support('sup1', request)
    expect(await checked('own1', request, 'card-A')).toMatchObject({ state: 'held' })
    const second = await checked('sup1', request, 'card-A')
    expect(second).toMatchObject({ state: 'cancelling', reason: 'same_card' })

    // The first keeps the place; the second is let go, and the Log says why.
    expect(await paymentOf('own1', request)).toMatchObject({ state: 'held' })
    expect(await paymentOf('sup1', request)).toMatchObject({
      state: 'cancelling',
      reason: 'same_card',
    })
    // The worker's release then settles it with the reason the payment carries.
    const letGo = await paymentOf('sup1', request)
    await accepted(
      { type: 'songs.release_hold', paymentId: letGo.id, reason: 'same_card' },
      worker(),
    )
    expect(await paymentOf('sup1', request)).toMatchObject({
      state: 'released',
      reason: 'same_card',
    })

    // A release, never a refund: no refund row, and no Log line saying refunded.
    expect(
      (await rows('select 1 from restro.payment_refunds where venue_id = $1', [world.venueId]))
        .length,
    ).toBe(0)
    const money = await rows(
      `select to_state, reason from restro.log_entries
        where song_request_id = $1 and kind = 'song_request.money'`,
      [request],
    )
    expect(money.map((row) => row.to_state)).not.toContain('refunded')
    expect(money).toContainEqual({ to_state: 'cancelling', reason: 'same_card' })
  })

  // The guardrail that keeps `songs.hold_unknown`'s enum narrow: `same_card` is decided inside
  // `songs.hold_checked`, against the card behind the hold. Asked for from outside, it would tell a
  // guest "this song was already asked for with this card" about a hold nothing was compared for.
  it('refuses `same_card` asked for through songs.hold_unknown', async () => {
    const request = await ask('own11')
    const payment = await atTheForm('own11', request)
    expect(
      await run(
        { type: 'songs.hold_unknown', paymentId: payment.id, reason: 'same_card' },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'invalid_command' })
    expect(await paymentOf('own11', request)).toMatchObject({ state: 'awaiting_guest' })
  })

  it("counts the asker's own card as one of the cards behind the request", async () => {
    const request = await ask('own2')
    await support('sup2', request)
    // The guest's hold stands first on card B; the asker then pays with the same card.
    await checked('sup2', request, 'card-B')
    expect(await checked('own2', request, 'card-B')).toMatchObject({
      state: 'cancelling',
      reason: 'same_card',
    })
    expect(await paymentOf('sup2', request)).toMatchObject({ state: 'held' })
  })

  it('never lets a null key match or release anything, and a second card is never caught', async () => {
    const request = await ask('own3')
    await support('sup3', request)
    await support('sup3b', request)
    expect(await checked('own3', request, null)).toMatchObject({ state: 'held' })
    expect(await checked('sup3', request, null)).toMatchObject({ state: 'held' })
    // A different card is a different guest, as far as this guard can see (approved limit 4).
    expect(await checked('sup3b', request, 'card-C')).toMatchObject({ state: 'held' })
    const states = await rows(
      `select p.state from restro.payments p where p.song_request_id = $1`,
      [request],
    )
    expect(states.map((row) => row.state)).toEqual(['held', 'held', 'held'])
    // And a null key leaves no hash behind.
    const hashes = await rows(
      `select card_hash from restro.song_supports where song_request_id = $1 and card_hash is not null`,
      [request],
    )
    expect(hashes).toHaveLength(1)
  })

  it('lets the same card stand behind two different requests (no unique index)', async () => {
    const one = await ask('own4')
    const two = await ask('own5')
    await checked('own4', one, 'card-D')
    expect(await checked('own5', two, 'card-D')).toMatchObject({ state: 'held' })
  })

  it('lets a card be used again once the hold that stood on it was let go', async () => {
    const request = await ask('own6')
    await support('sup6', request)
    const first = await checked('own6', request, 'card-E')
    expect(first).toMatchObject({ state: 'held' })
    const standing = await paymentOf('own6', request)
    await accepted(
      { type: 'songs.release_hold', paymentId: standing.id, reason: 'hold_expired' },
      worker(),
    )
    expect(await checked('sup6', request, 'card-E')).toMatchObject({ state: 'held' })
  })

  // The hash is of the card behind the row's payment. A guest who asks again has another payment, and
  // until the provider names its card nothing is known of it (#1233): the first card's hash left on the
  // row would refuse the guest who really pays with that card.
  it('forgets the card of a payment its guest asked again over', async () => {
    const request = await ask('own12')
    await support('sup12', request)
    await support('other12', request)
    await checked('sup12', request, 'card-J')
    await accepted(
      {
        type: 'song_request.withdraw',
        sessionHash: sessionOf('sup12'),
        songRequestId: request,
      },
      guest(),
    )
    await support('sup12', request)
    // Their second card carries no key at all, so nothing is compared or written for it.
    expect(await checked('sup12', request, null)).toMatchObject({ state: 'held' })
    expect(await checked('other12', request, 'card-J')).toMatchObject({ state: 'held' })
  })

  // What the guest reads there ("pay with another card") is something they can do (#747, #1233).
  it('lets the guest it refused ask again with another card', async () => {
    const request = await ask('own13')
    await support('sup13', request)
    await checked('own13', request, 'card-K')
    expect(await checked('sup13', request, 'card-K')).toMatchObject({ state: 'cancelling' })
    await support('sup13', request)
    expect(await checked('sup13', request, 'card-L')).toMatchObject({ state: 'held' })
  })

  it('orders two holds on one card reaching `held` together: one stands, one is let go', async () => {
    const request = await ask('own7')
    await support('sup7', request)
    const first = await atTheForm('own7', request)
    const second = await atTheForm('sup7', request)
    const answers = await Promise.all([
      checkedPayment(first, 'card-F'),
      checkedPayment(second, 'card-F'),
    ])
    expect(answers.map((answer) => answer.state).sort()).toEqual(['cancelling', 'held'])
    const states = await rows(
      `select p.state, p.reason from restro.payments p where p.song_request_id = $1 order by p.state`,
      [request],
    )
    expect(states).toEqual([
      { state: 'cancelling', reason: 'same_card' },
      { state: 'held', reason: null },
    ])
  })

  it('keeps only a hash of the key, and never shows it: not in the Log, the queue or the guest API', async () => {
    const request = await ask('own8')
    await checked('own8', request, 'card-SECRET-KEY-8')
    const [row] = await rows(
      `select card_hash from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
      [request, sessionOf('own8')],
    )
    const hash = row?.card_hash as string
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain('SECRET')

    const everything = JSON.stringify([
      await rows('select * from restro.log_entries where venue_id = $1', [world.venueId]),
      await queue(),
      await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf('own8'),
      }),
    ])
    expect(everything).not.toContain('card-SECRET-KEY-8')
    expect(everything).not.toContain(hash)
  })

  // The night's sweep closes the door, so this runs last.
  it('clears the hash and the action ids on every `song_supports` row of the night, a played request included', async () => {
    const open = await ask('own9')
    await checked('own9', open, 'card-G')
    const played = await ask('own10')
    await checked('own10', played, 'card-H')
    // The request that succeeded: settled before the sweep, so the sweep's own lock list (the
    // night's open requests) does not include it, and its hash must go all the same.
    await world.owner.query(
      `update restro.song_requests
          set status = 'played', settled_at = now(), marked_at = now(), marked_by = $2
        where id = $1`,
      [played, `user:${djId}`],
    )
    // A free request: its `song_supports` row has no payment, so no card hash, but it carries the
    // action id.
    const free = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('own11free'),
        songId: await freshSong(),
        free: true,
      },
      guest(),
    )
    const freeRequest = free.songRequestId as string
    const actionIds = async () =>
      await rows(
        `select 'request' as kind, r.action_id, r.is_free, null as card_hash from restro.song_requests r
          where r.venue_id = $1 and r.service_date = $2
         union all
         select 'support', s.action_id, s.is_free, s.card_hash from restro.song_supports s
           join restro.song_requests r on r.tenant_id = s.tenant_id and r.id = s.song_request_id
          where r.venue_id = $1 and r.service_date = $2`,
        [world.venueId, night],
      )
    const standing = await actionIds()
    expect(standing.filter((row) => row.action_id === null)).toHaveLength(0)
    const freeSupports = standing.filter((row) => row.kind === 'support' && row.is_free === true)
    expect(freeSupports.length).toBeGreaterThan(0)
    expect(freeSupports.every((row) => row.card_hash === null)).toBe(true)
    const before = await rows(
      `select count(*)::int as n from restro.song_supports s
         join restro.song_requests r on r.tenant_id = s.tenant_id and r.id = s.song_request_id
        where r.venue_id = $1 and s.card_hash is not null`,
      [world.venueId],
    )
    expect(before[0]?.n as number).toBeGreaterThan(2)

    await accepted({ type: 'song_night.sweep', serviceDate: night }, worker())
    const after = await rows(
      `select count(*)::int as n from restro.song_supports where venue_id = $1 and card_hash is not null`,
      [world.venueId],
    )
    expect(after[0]?.n).toBe(0)
    // The action ids go too, on requests and `song_supports` rows alike, the free one's
    // `song_supports` row included.
    const swept = await actionIds()
    expect(swept).toHaveLength(standing.length)
    expect(swept.filter((row) => row.action_id !== null)).toHaveLength(0)
    const [freeSupport] = await rows(
      'select action_id from restro.song_supports where song_request_id = $1',
      [freeRequest],
    )
    expect(freeSupport?.action_id).toBeNull()
    // A second sweep of the swept night changes nothing and says so.
    const again = await accepted({ type: 'song_night.sweep', serviceDate: night }, worker())
    expect(again).toMatchObject({ already: true })
    const [still] = await rows('select status from restro.song_requests where id = $1', [played])
    expect(still?.status).toBe('played')
  })
})
