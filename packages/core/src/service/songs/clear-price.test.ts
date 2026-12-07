// The venue's song price becomes clearable (#991, D196), on a real Postgres as the restro_app role.
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// #982 built the destination — a venue with no price takes every request free — and nothing could
// reach it from a venue that had a price. What this file pins:
//
// 1. **a clear is the end of the current row with no successor.** `song_prices` is a history, so
//    the row is ended and never rewritten or deleted, and the partial unique index allows zero
//    current rows because it forbids two, not none. A cleared venue is one with nothing current;
// 2. **a second clear changes nothing** and is answered, not refused: the handler is idempotent by
//    the state it reads, as `song_prices.set` is when the price it is given is the price that
//    stands;
// 3. **what was asked at a price keeps it** (D162 point 4). This is the claim the ticket asks to be
//    proved rather than assumed, and it rests on three things the code already does: the ask
//    freezes `is_free`, `amount_minor`, `currency` and `price_id` onto the request
//    (`ask.ts:197-201`), a later ask on the same request reads the request's own row and not the
//    price (`addSupport`, `ask.ts:409-410` and `429-434`), and `queueOrder()` reads no price at all
//    (`rows.ts:652`). The row the request points at is ended, not gone, so the history still
//    answers what it was asked at;
// 4. **the next ask is free**, with no price row behind it and no payment — #982's venue, now
//    arrived at from a priced one;
// 5. **the mixed queue this creates**: paid requests waiting beside free ones, which until this
//    ticket could not happen in one night. `queueOrder()` puts the paid block first, orders it by
//    the money standing on each request and orders the free block by the guests who asked (D193);
// 6. **clearing with requests on is allowed**: #982 removed the guard that refused a venue with no
//    price taking requests, and nothing has put it back;
// 7. **the greeting prices come back when a price is set again** (#999). Clearing destroys nothing:
//    the ended row still holds both greeting amounts, so the view hands the screen what the venue
//    last charged instead of asking an owner to remember it. What it hands over is the **most
//    recent** ended row's values and never an older one, which is what keeps a greeting price the
//    owner cleared on purpose from coming back to life.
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
import { readSongSettings } from './settings-read'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

/** One per guest in these tests, so no two asks ever meet on the same song (D166 joins those). */
const TITLES = [
  'Parked',
  'Alma',
  'Boris',
  'Clara',
  'Dimo',
  'Elena',
  'Filip',
  'Gabi',
  'Hris',
] as const

describe.skipIf(!hasDatabase)('clearing the song price (as the restro_app role)', () => {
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
  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

  /** The owner taking the price away: the command this ticket adds. */
  const clearPrice = async () => await run({ type: 'song_prices.clear' }, person(ownerId))
  const clearAccepted = async () => {
    const result = await clearPrice()
    expect(result.status, `clear: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  /**
   * The venue pricing its requests. Every test below sets or clears the price it depends on, so
   * none of them reads a state left behind by the one above: this file shares one world across
   * seven tests, and a test inserted between two others must not be able to break a neighbour.
   */
  const setPrice = async (
    requestMinor: number,
    tied: number | null = 300,
    free: number | null = 400,
  ) =>
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor,
        tiedGreetingMinor: tied,
        freeGreetingMinor: free,
      },
      person(ownerId),
    )

  /** A paid ask: the handle hash rides along, as the guest's own card form mints one (D127 2.2). */
  const ask = async (who: string, title: string) => {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: songs.get(title),
        handleHash: handleOf(who),
      },
      guest(),
    )
    return details.songRequestId as string
  }
  /** A second guest asking for a song already waiting (D166): their money stands behind it too. */
  const support = async (who: string, songRequestId: string) =>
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
  /** The provider's answer that a guest's hold stands, set by hand as the worker's check would. */
  const stands = async (who: string, songRequestId: string) => {
    const done = await world.owner.query(
      `update restro.payments set state = 'held'
         where id = (select payment_id from restro.song_supports
                      where song_request_id = $1 and guest_session_hash = $2)`,
      [songRequestId, sessionOf(who)],
    )
    expect(done.rowCount).toBe(1)
  }

  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select kind, is_free, amount_minor::int as amount_minor, currency, price_id, status
         from restro.song_requests where id = $1`,
        [id],
      )
    )[0]
  const supportRow = async (id: string, who: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, payment_id
         from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0]
  const priceRows = async () =>
    await rows(
      `select id, request_minor::int as request_minor, ended_at
         from restro.song_prices where venue_id = $1 order by started_at, id`,
      [world.venueId],
    )
  const currentPriceRows = async () => (await priceRows()).filter((row) => row.ended_at === null)
  const paymentCount = async (id: string) =>
    (
      await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [id])
    )[0]?.n

  /** The DJ's queue, in the order `queueOrder()` puts it: what this ticket's mixed night reads. */
  const queueIds = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-clear-price' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue.queue.map((row) => row.id)
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-clear-price')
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
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      },
      person(ownerId),
    )
    // Requests are on throughout: the venue goes on taking them with no price, free (D196).
    await accepted(
      { type: 'song_settings.set', requestsOn: true, freeRequestsPerGuest: 20 },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // One request parks in the set, so every request these tests make stays `waiting` — the state
    // the queue is ordered in, and the one a guest may add their ask to.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(djId))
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

  it('ends the current price row, writes no successor, and keeps the history', async () => {
    await setPrice(500)
    const before = await priceRows()
    const [current] = await currentPriceRows()
    expect(current?.request_minor).toBe(500)

    const details = await clearAccepted()
    expect(details).toMatchObject({ priceId: current?.id })

    const after = await priceRows()
    // No successor, and nothing lost: the very rows that stood before, in the same order.
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id))
    // And the row that stood is ended, never rewritten and never deleted (D162 point 4).
    const ended = after.find((row) => row.id === current?.id)
    expect(ended?.request_minor).toBe(500)
    expect(ended?.ended_at).not.toBeNull()
    // And nothing current, which is what a free venue is: zero rows the index allows, since it
    // forbids two and not none.
    expect(await currentPriceRows()).toEqual([])
  })

  it('answers a second clear as unchanged, and writes nothing', async () => {
    await setPrice(500)
    await clearAccepted()
    const before = await priceRows()
    const details = await clearAccepted()
    expect(details).toMatchObject({ unchanged: true })
    expect(await priceRows()).toEqual(before)
  })

  it('leaves the venue taking requests, now free (#982 removed the guard that refused it)', async () => {
    // Whatever stood before: this test is about the venue with nothing current.
    await clearAccepted()
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.requestsOn).toBe(true)
    expect(view.prices).toBeNull()
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf('onlooker'),
    })
    expect(read?.price).toBeNull()
  })

  it('leaves every waiting paid request at the price it was asked at (D162 point 4)', async () => {
    // Asked and paid for while the price stood, then the price is taken away under them.
    await setPrice(500)
    const [priced] = await currentPriceRows()
    const alma = await ask('alma', 'Alma')
    const boris = await ask('boris', 'Boris')
    await stands('alma', alma)
    await stands('boris', boris)

    await clearAccepted()

    for (const id of [alma, boris]) {
      expect(await requestRow(id)).toMatchObject({
        is_free: false,
        amount_minor: 500,
        currency: 'EUR',
        // The row it was asked at is ended, not gone: the request still points at it.
        price_id: priced?.id,
        status: 'waiting',
      })
    }
    expect(await supportRow(alma, 'alma')).toMatchObject({ is_free: false, amount_minor: 500 })
    expect(await paymentCount(alma)).toBe(1)
  })

  it('takes the next ask free, with no price row behind it and no payment', async () => {
    await clearAccepted()
    const clara = await ask('clara', 'Clara')
    expect(await requestRow(clara)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'waiting',
    })
    expect(await paymentCount(clara)).toBe(0)
    expect(await supportRow(clara, 'clara')).toMatchObject({ is_free: true, amount_minor: 0 })
  })

  // **The mixed queue, which could not exist before this ticket.** Paid requests from before the
  // clear wait beside free ones asked after it: `queueOrder()` puts the paid block first whatever
  // the money or the guests say, orders the paid block by the money standing on each request and
  // the free block by the guests who asked for it (D193), and breaks every remaining tie by the
  // earlier ask.
  it('orders the mixed queue paid before free, by money and then by guests', async () => {
    // Its own price first: the tests above leave the venue cleared, and asks made there are taken
    // free, so without this the paid half of the mixed queue would not exist at all.
    await setPrice(500)
    // A paid pair: Dimo carries two guests' holds, Elena one, so Dimo stands above Elena.
    const dimo = await ask('dimo', 'Dimo')
    const elena = await ask('elena', 'Elena')
    await stands('dimo', dimo)
    await stands('elena', elena)
    await support('dimo-two', dimo)
    await stands('dimo-two', dimo)

    await clearAccepted()

    // A free pair, asked after the clear: Gabi is asked for by two guests, Filip by one, so Gabi
    // stands above Filip although Filip asked first.
    const filip = await ask('filip', 'Filip')
    const gabi = await ask('gabi', 'Gabi')
    await support('gabi-two', gabi)

    const order = await queueIds()
    const at = (id: string) => {
      const index = order.indexOf(id)
      expect(index, `${id} is not in the queue`).toBeGreaterThanOrEqual(0)
      return index
    }
    // Every paid request above every free one, and no interleaving.
    expect(at(dimo)).toBeLessThan(at(elena))
    expect(at(elena)).toBeLessThan(at(gabi))
    expect(at(gabi)).toBeLessThan(at(filip))
  })

  // **What the screen is told to offer when a price is set again (#999).** The loss was never in
  // the clear — `song_prices` is a history and the ended row keeps both greeting amounts — but in
  // the screen, which built its command from the current row and so sent nulls where there was
  // none. The view carries the last ended row's two greeting amounts, and the panel sends those.
  it('remembers what the venue last charged for a greeting, where it has taken its price away', async () => {
    await setPrice(500, 300, 400)
    await clearAccepted()
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.prices).toBeNull()
    expect(view.greetingPricesBefore).toEqual({ tiedGreetingMinor: 300, freeGreetingMinor: 400 })
  })

  it('offers nothing to remember while a price stands: the current row carries them', async () => {
    await setPrice(500, 300, 400)
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.prices).toMatchObject({ tiedGreetingMinor: 300, freeGreetingMinor: 400 })
    expect(view.greetingPricesBefore).toBeNull()
  })

  // A venue of this tenant with no price row at all, which is what a venue that has never set a
  // price looks like to this read: there is nothing to remember, so the screen sends nulls and the
  // venue takes no greeting until its owner prices one.
  it('offers nothing to remember at a venue that never set a price', async () => {
    const view = await readSongSettings(world.app, world.tenantId, newId('vn'))
    expect(view.prices).toBeNull()
    expect(view.greetingPricesBefore).toBeNull()
  })

  // **The trap.** A greeting price the owner took away on purpose was null on the row that stood
  // when they cleared the request price, so it stays null. Only the most recent ended row is read:
  // looking further back for a number would resurrect a price the owner had deliberately removed.
  it('leaves a greeting price the owner cleared on purpose cleared', async () => {
    await setPrice(500, 300, 400)
    // The owner stops taking a greeting with a song, and goes on charging for one on its own.
    await setPrice(500, null, 400)
    await clearAccepted()
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.greetingPricesBefore).toEqual({
      tiedGreetingMinor: null,
      freeGreetingMinor: 400,
    })
  })

  // The two halves meeting: what the view offers, sent back as the panel sends it, is what the new
  // current row carries — so the greeting rows appear already filled and nothing is retyped.
  it('writes the remembered greeting prices onto the new current row', async () => {
    await setPrice(500, 300, 400)
    await clearAccepted()
    const remembered = (await readSongSettings(world.app, world.tenantId, world.venueId))
      .greetingPricesBefore
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 600,
        tiedGreetingMinor: remembered?.tiedGreetingMinor ?? null,
        freeGreetingMinor: remembered?.freeGreetingMinor ?? null,
      },
      person(ownerId),
    )
    const rows = await currentPriceRows()
    expect(rows).toHaveLength(1)
    const [current] = await world.owner
      .query(
        `select request_minor::int as request_minor, tied_greeting_minor::int as tied_greeting_minor,
                free_greeting_minor::int as free_greeting_minor
           from restro.song_prices where id = $1`,
        [rows[0]?.id],
      )
      .then((answer) => answer.rows as Record<string, unknown>[])
    expect(current).toMatchObject({
      request_minor: 600,
      tied_greeting_minor: 300,
      free_greeting_minor: 400,
    })
  })

  it('reads in the Log as the price the owner took away', async () => {
    await setPrice(700, null, null)
    const [priced] = await currentPriceRows()
    await clearAccepted()
    const log = await rows(
      `select to_state, details::text as details from restro.log_entries
         where venue_id = $1 and kind = 'song_settings.changed'
         order by seq desc limit 1`,
      [world.venueId],
    )
    // Its own state, which is what picks the sentence: the Log reads as the price being taken away
    // and not as prices changing (`SONG_SETTINGS_SENTENCES`, `lg_sq_settings_price_removed`).
    expect(log[0]?.to_state).toBe('price_removed')
    // And the entry names the price row that ended, so the night's Log says which price went away.
    expect(String(log[0]?.details)).toContain(String(priced?.id))
  })
})
