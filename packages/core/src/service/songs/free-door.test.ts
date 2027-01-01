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
// 5. **the door is for songs, and a greeting is no longer one of its asks** (D203): the ask takes
//    no words at all, so the flag can never reach a greeting — what a greeting costs is decided on
//    its own door, from the venue's own greeting price and switch (`no-price-free.test.ts`);
// 6. **the choice survives the phone's own way in** (#1206): `askForSong` is what the web app calls,
//    and it once dropped the flag, so every free ask was taken as a paid one while the tests above,
//    which send the command itself, stayed green.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { askForSong, readGuestSongs } from './guest'
import { confirmCard, endCard } from './test-cards'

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
  'Papa',
  'Quebec',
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
    (await applyService(world.app, await seenNow(world, command), context)).result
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
        `select kind, is_free, amount_minor::int as amount_minor, price_id, status, greeting_text
         from restro.song_requests where id = $1`,
        [id],
      )
    )[0]
  const supportRow = async (id: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, payment_id, receipt_email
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
        greetingMinor: 300,
      },
      person(ownerId),
    )
    // The door is **shut**, as it is by default (D171): the first tests are about that.
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        greetingsOn: true,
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
    // Their card holds, so Alpha is with the DJ (D207) and every later request waits behind it.
    await confirmCard(world, details.songRequestId as string, sessionOf('ann'))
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

  // Their own request answers before the paid one does (issue 1422): a paid ask whose answer was
  // lost, sent again as a free one, is about a request they already have.
  it('answers a guest’s own paid request as already asked, never as a free ask not taken', async () => {
    const before = await rows(
      'select count(*)::int as n from restro.song_supports where guest_session_hash = $1',
      [sessionOf('payer-waiting')],
    )
    expect(await refusedWith('payer-waiting', 'Mike', { free: true })).toBe('already_supporting')
    expect(
      await rows(
        'select count(*)::int as n from restro.song_supports where guest_session_hash = $1',
        [sessionOf('payer-waiting')],
      ),
    ).toEqual(before)
  })

  // An ask whose payment is over is not one they still have (#1233), so the paid request on the song
  // answers: here the others' money keeps it live.
  it('does not answer already asked where the guest’s own payment on the request is over', async () => {
    const paid = await askAccepted('payer-over', 'Kilo')
    const id = paid.songRequestId as string
    await askAccepted('payer-stays', 'Kilo')
    await confirmCard(world, id, sessionOf('payer-stays'))
    await endCard(world, id, sessionOf('payer-over'), 'hold_expired')
    expect((await guestRead('payer-over')).livePaid).toContain(refs.get('Kilo'))
    expect(await refusedWith('payer-over', 'Kilo', { free: true })).toBe('free_not_allowed')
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

  // **The door is for songs, and words are not one of its asks any more** (D203): the ask's schema
  // is strict and carries no `greetingText`, so the free flag has nothing to reach. This is the
  // seam the three deleted cases used to hold: the greeting's own no-charge switch is read on the
  // greeting's own door, where `no-price-free.test.ts` pins it with a song named and without.
  it('is for songs only: words sent with a free ask are refused by the command itself', async () => {
    await settings({ greetingsOn: true, freeGreetingsOn: true })
    const result = await run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('ida'),
        songId: songs.get('Lima'),
        greetingText: 'Hello from table four',
        free: true,
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'invalid_command' })
  })

  // And the free song itself is still a song and nothing else: no words on its row, which is where
  // a greeting used to live (D199), and the greeting's own order is the only thing that carries any.
  it('leaves a free ask’s row with no words of a greeting on it', async () => {
    const details = await askAccepted('ida', 'Nova', { free: true })
    expect(await requestRow(details.songRequestId as string)).toMatchObject({
      kind: 'song',
      is_free: true,
      greeting_text: null,
    })
  })
  // The phone's own way in (#1206): the function the web app calls, not the command behind it.
  describe('through `askForSong`, as the web app asks', () => {
    const phone = (who: string, title: string, over: { readonly free?: boolean } = {}) => {
      const songId = songs.get(title)
      if (songId === undefined) throw new Error(`no song ${title}`)
      return askForSong(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        seenMinor: over.free === true ? 0 : 500,
        ...over,
      })
    }

    it('takes the free choice free: no payment, and no handle to open a card step with', async () => {
      const result = await phone('phone-free', 'Papa', { free: true })
      expect(result).toMatchObject({ status: 'accepted', details: { free: true } })
      expect(result.paymentHandle).toBeUndefined()
      const id = (result as { details: Record<string, unknown> }).details.songRequestId as string
      expect(await requestRow(id)).toMatchObject({ is_free: true, amount_minor: 0 })
      expect(await paymentCount(id)).toBe(0)
    })

    it('joins a free request free, and leaves the song free', async () => {
      const result = await phone('phone-join', 'Papa', { free: true })
      expect(result).toMatchObject({
        status: 'accepted',
        details: { supported: true, free: true },
      })
      expect(result.paymentHandle).toBeUndefined()
      const id = (result as { details: Record<string, unknown> }).details.songRequestId as string
      expect(await requestRow(id)).toMatchObject({ is_free: true })
      expect(await paymentCount(id)).toBe(0)
    })

    it('still opens a payment for the ordinary ask, which carries no choice', async () => {
      const result = await phone('phone-paid', 'Quebec')
      expect(result).toMatchObject({ status: 'accepted', details: { free: false } })
      expect(result.paymentHandle).toEqual(expect.any(String))
      const id = (result as { details: Record<string, unknown> }).details.songRequestId as string
      expect(await requestRow(id)).toMatchObject({ is_free: false, amount_minor: 500 })
      expect(await paymentCount(id)).toBe(1)
    })

    it('refuses the free choice by name on a song somebody is paying for, and opens nothing', async () => {
      const before = await rows(
        'select count(*)::int as n from restro.payments where venue_id = $1',
        [world.venueId],
      )
      const result = await phone('phone-late', 'Quebec', { free: true })
      expect(result).toMatchObject({ status: 'refused', code: 'free_not_allowed' })
      expect(
        await rows('select count(*)::int as n from restro.payments where venue_id = $1', [
          world.venueId,
        ]),
      ).toEqual(before)
    })

    it('refuses the free choice by name once the venue has shut the door', async () => {
      await settings({ freeRequestsOn: false })
      expect(await phone('phone-shut', 'Oscar', { free: true })).toMatchObject({
        status: 'refused',
        code: 'free_not_allowed',
      })
      await settings({ freeRequestsOn: true })
    })
  })
})
