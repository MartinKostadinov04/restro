// The second door: a guest chooses a free request at a venue that has a price (#992, D162): on a
// real Postgres, as the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every
// integration test of this folder is.
//
// What it pins, with the screen's choice read from the same place the screen reads it:
//
// 1. **shut by default**: no choice is offered (`freeRequests` is false and the read lists nothing),
//    and an ask that carries the flag is refused `free_not_allowed` by name;
// 2. **open**: the choice is offered, and a free ask is taken free — a free row, no amount, no price
//    row, no payment, and no address kept even where one was sent (D189 point 8a);
// 3. **Martin's rule (12-07), both sides**: a song with a *live* paid request — waiting or with the
//    DJ — is listed for the screen to offer no choice on, and a free ask that still arrives for one
//    **still waiting** is refused rather than turned into a paid join; a request that was
//    withdrawn, played, released or swept is not live, so the song is not listed and the free ask
//    is taken. On a song the DJ already has, that refusal is relaxed: there is no place in the paid
//    block to ride, so the same tap is a free backing (D200, `with-dj-backing.test.ts`);
// 4. D193's per-guest cap on this path: it limits the free ask and never the paid one;
// 5. **the tied greeting on the free door**: refused `free_greeting_not_allowed` while the venue's
//    no-charge switch for that kind is off, taken at no charge while it is on, and a paid ask's
//    greeting still priced as before;
// 6. the door is for songs only: the flag on a greeting sent on its own is refused.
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
  'Kilo',
  'Lima',
  'Mike',
  'Nova',
  'Oscar',
] as const

describe.skipIf(!hasDatabase)('the free door at a priced venue (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  const songs = new Map<string, string>()
  const refs = new Map<string, string>()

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

  /** A guest's ask for a song: paid with a handle, or free with the flag and no handle. */
  const ask = (who: string, title: string, over: Record<string, unknown> = {}) =>
    run(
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
  const askAccepted = async (who: string, title: string, over: Record<string, unknown> = {}) => {
    const result = await ask(who, title, over)
    expect(result.status, `${who} ${title}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }
  const refusedWith = async (who: string, title: string, over: Record<string, unknown> = {}) => {
    const result = await ask(who, title, over)
    expect(result.status, `${who} ${title}: ${JSON.stringify(result)}`).toBe('refused')
    return (result as { code: string }).code
  }
  const requestRow = async (id: string) =>
    (
      await rows(
        `select kind, is_free, amount_minor::int as amount_minor, price_id, status, greeting_state
         from restro.song_requests where id = $1`,
        [id],
      )
    )[0]
  const supportRow = async (id: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, greeting_minor::int as greeting_minor,
                payment_id, receipt_email
         from restro.song_supports where song_request_id = $1 order by supported_at limit 1`,
        [id],
      )
    )[0]
  const paymentCount = async (id: string) =>
    (
      await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [id])
    )[0]?.n
  /** What the guest's phone reads: the read itself, as the screen is handed it. */
  const guestRead = async (who: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    if (read === null) throw new Error('no venue')
    return read
  }
  /** Settles a live request the way the night does, without the money (this is about the song). */
  const settle = async (id: string, status: 'withdrawn' | 'played' | 'released' | 'swept') => {
    if (status === 'played') {
      await world.owner.query(
        `update restro.song_requests
            set status = 'played', settled_at = now(), marked_at = now(), marked_by = $2
          where id = $1`,
        [id, `user:${ownerId}`],
      )
      return
    }
    await world.owner.query(
      'update restro.song_requests set status = $2, settled_at = now() where id = $1',
      [id, status],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-free-door')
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
      const ref = `ref-${id}`
      await world.owner.query(
        `insert into restro.songs
           (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
         values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
        [id, ref, title],
      )
      songs.set(title, id)
      refs.set(title, ref)
    }
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        tiedGreetingMinor: 300,
        freeGreetingMinor: null,
      },
      person(ownerId),
    )
    // The door is **shut**, as it is by default (D171): the first tests are about that.
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        tiedGreetingsOn: true,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // A set of one: the first request of the night goes to the DJ, every later one stays waiting.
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

  it('is shut by default: no choice is offered, and a free ask is refused by name', async () => {
    const read = await guestRead('ann')
    expect(read.price).not.toBeNull()
    expect(read.freeRequests).toBe(false)
    expect(read.livePaid).toEqual([])
    expect(await refusedWith('ann', 'Alpha', { free: true })).toBe('free_not_allowed')
    // The ordinary ask is the paid one, as it always was.
    const details = await askAccepted('ann', 'Alpha')
    expect(details).toMatchObject({ free: false })
    expect(await paymentCount(details.songRequestId as string)).toBe(1)
    // And a shut door lists nothing, though a paid request is now live: the list is read only where
    // there is a choice to take away.
    expect((await guestRead('ann')).livePaid).toEqual([])
  })

  it('opens when the venue says so, and the screen is told', async () => {
    await settings({ freeRequestsOn: true })
    expect((await guestRead('ann')).freeRequests).toBe(true)
  })

  it('takes a free ask free: no amount, no price row, no payment, and no address kept', async () => {
    const details = await askAccepted('bea', 'Bravo', {
      free: true,
      receiptEmail: 'bea@example.com',
    })
    expect(details).toMatchObject({ free: true, amountMinor: 0 })
    const id = details.songRequestId as string
    expect(await requestRow(id)).toMatchObject({
      kind: 'song',
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'waiting',
    })
    expect(await supportRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      greeting_minor: 0,
      payment_id: null,
      receipt_email: null,
    })
    expect(await paymentCount(id)).toBe(0)
  })

  it('lists a song with a live paid request, and no free one', async () => {
    const read = await guestRead('cy')
    // Alpha was asked for paid and is with the DJ; Bravo is a free request, which is not listed.
    expect(read.livePaid).toContain(refs.get('Alpha'))
    expect(read.livePaid).not.toContain(refs.get('Bravo'))
  })

  it('refuses a free ask on a waiting song with a live paid request, and leaves the paid join open', async () => {
    // **A song still waiting**, which is what this guard is for: a free ask there would take the
    // front of the paid block without paying for it. On a song the DJ already has there is no place
    // in that block to take, so the same tap is a free backing and not a refusal (D200), which is
    // pinned in `with-dj-backing.test.ts` — and Alpha, asked first into a set of one, is one of
    // those. Mike is asked now, so the set is full and it waits.
    const paid = await askAccepted('payer-waiting', 'Mike')
    const [waiting] = await rows('select status from restro.song_requests where id = $1', [
      paid.songRequestId,
    ])
    expect(waiting).toMatchObject({ status: 'waiting' })

    expect(await refusedWith('cy', 'Mike', { free: true })).toBe('free_not_allowed')
    // Nothing was written, and no card step opened for a guest who asked for none.
    const [count] = await rows(
      'select count(*)::int as n from restro.song_supports where guest_session_hash = $1',
      [sessionOf('cy')],
    )
    expect(count?.n).toBe(0)
    const joined = await askAccepted('cy', 'Mike')
    expect(joined).toMatchObject({ supported: true, free: false })
  })

  // The other side of Martin's rule: a request that is no longer live does not take the choice away.
  describe.each(['withdrawn', 'played', 'released', 'swept'] as const)(
    'once it was %s',
    (status) => {
      const title = { withdrawn: 'Charlie', played: 'Delta', released: 'Echo', swept: 'Foxtrot' }[
        status
      ]

      it('is not listed, and a free ask for the song is taken', async () => {
        const paid = await askAccepted(`payer-${status}`, title)
        expect((await guestRead('dee')).livePaid).toContain(refs.get(title))
        await settle(paid.songRequestId as string, status)
        expect((await guestRead('dee')).livePaid).not.toContain(refs.get(title))
        const free = await askAccepted(`dee-${status}`, title, { free: true })
        expect(free).toMatchObject({ free: true, amountMinor: 0 })
        expect(free.songRequestId).not.toBe(paid.songRequestId)
      })
    },
  )

  it('caps the free ask, on the guest’s waiting free requests, and never the paid one (D193)', async () => {
    // One waiting free request is the default allowance.
    await askAccepted('eli', 'Golf', { free: true })
    expect(await refusedWith('eli', 'Hotel', { free: true })).toBe('free_limit_reached')
    // The paid ask is never capped and does not count.
    await askAccepted('eli', 'Hotel')
    expect(await refusedWith('eli', 'India', { free: true })).toBe('free_limit_reached')
  })

  // **Test (b) of the ticket, the one that would have caught the unreachable switch**: the command
  // reads the venue's no-charge switch for the tied kind on the free path, so the owner must be
  // able to reach it beside a price — the panel's own test pins that it can.
  it('refuses a tied greeting on a free ask while the venue does not give that kind away', async () => {
    await settings({ freeTiedGreetingsOn: false })
    expect(await refusedWith('fay', 'India', { free: true, greetingText: 'Happy birthday' })).toBe(
      'free_greeting_not_allowed',
    )
    // The free ask without the words is taken.
    await askAccepted('fay', 'India', { free: true })
  })

  it('takes it, at no charge, once the venue does', async () => {
    await settings({ freeTiedGreetingsOn: true })
    const details = await askAccepted('gus', 'Kilo', { free: true, greetingText: 'Happy birthday' })
    const id = details.songRequestId as string
    expect(await requestRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      greeting_state: 'waiting',
    })
    expect(await supportRow(id)).toMatchObject({ amount_minor: 0, greeting_minor: 0 })
    expect(await paymentCount(id)).toBe(0)
  })

  it('still prices a paid ask’s greeting from the venue’s own price, whatever that switch says', async () => {
    await settings({ freeTiedGreetingsOn: true })
    const details = await askAccepted('hana', 'Lima', { greetingText: 'Happy birthday' })
    expect(details).toMatchObject({ free: false, amountMinor: 800 })
    expect(await supportRow(details.songRequestId as string)).toMatchObject({
      amount_minor: 800,
      greeting_minor: 300,
    })
  })

  it('is for songs only: the flag on a greeting sent on its own is refused', async () => {
    await settings({ freeStandingGreetingsOn: true, freeStandaloneGreetingsOn: true })
    const result = await run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('ida'),
        greetingText: 'Hello from table four',
        free: true,
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'free_not_allowed' })
  })
})
