// Popularity, not bidding, on a real Postgres (ticket #528, SR-8; decision log rows 1.3, 1.5,
// 1.10; D162 point 5, D164, D166, D193). The three things the ticket asks to be proved against the
// database rather than in memory:
//
// 1. **The paid order reads the standing money** (D193, #946; D166 counted guests until then; the
//    free block is ordered by the number of guests who asked, D193): the sum
//    of the payments that stand behind a song, never every payment row ever opened on it. One song
//    is touched by three guests, one of whom pays twice and one of whom takes their ask back: it
//    ends with more payment rows and more money opened than a song behind two fewer, and still
//    stands below the song whose standing money is more.
// 2. **A second ask that loses its race takes no money.** Two taps of the same guest's button are
//    run at the same time, and the request's night row is every song command's first lock, so the
//    second one reads the first one's `song_supports` row and refuses: one hold, never two. A
//    second ask on a request that has already left is refused the same way, with no payment row
//    behind it.
// 3. **A request already with the DJ does not move** while the queue below it reorders (D164: the
//    awaiting-play set has no order inside it, and nothing may pull a request back out of it).
//
// And, since the `song_supports` row's idempotency is read off the database and nowhere else, the
// three cases of #751 (migration `0071`, which gave `song_supports` its own `action_id`):
//
// 4. **A free retry is answered, not refused.** The same tap twice on a free request is accepted
//    both times. It used to be refused `already_supporting` on the second, because the
//    `song_supports` row was reached through its payment's copy of the id and a free
//    `song_supports` row has no payment (D162).
// 5. **A replay never revives a `song_supports` row the guest took back.** The row is one per guest
//    per request, so a stale replay of the tap that wrote it must answer from the row as it stands
//    and stop there, rather than fall through and insert over a withdrawal.
// 6. **The paying guest's retry is where it was.** The fix moved the key, not his behaviour.
//
// The set is sized to one and one request parks in it, so every request these tests make stays
// `waiting`, the one state a guest may add their ask to or withdraw from. Skipped without a
// database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
import { createHash, randomUUID } from 'node:crypto'

import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { readSongQueue } from './read'
import { confirmCard } from './test-cards'

/** A session hash as the guest page sends one: the sha-256 of its cookie, never the cookie. */
const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')

/** A payment handle's hash, which the guest's page mints for its own card form (D127 2.2). */
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = [
  'Park',
  'Guests',
  'Three',
  'Settled',
  'Race',
  'Lower',
  'Upper',
  // The three nights of #751: a free retry, a free withdrawal replayed, and a paid retry.
  'Free',
  'Taken',
  'Paid',
]

describe.skipIf(!hasDatabase)('popularity, not bidding (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
  let parked: string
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

  async function ask(who: string, title: string): Promise<string> {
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

  const support = async (who: string, songRequestId: string) =>
    await run(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songRequestId,
        handleHash: handleOf(who),
      },
      guest(),
    )

  /** A free request, where the venue allows one (D162): no price row and no payment handle. */
  async function askFree(who: string, title: string): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: songs.get(title),
        free: true,
      },
      guest(),
    )
    return details.songRequestId as string
  }

  /**
   * One named tap of the "Ask for it too" button (#751). The action id is the caller's, so the same
   * tap can be sent twice as a phone back from a lost answer sends it. A free request's
   * `song_supports` row carries no payment handle, which is exactly the case the old lookup could
   * not find.
   */
  const supportTap = async (who: string, songRequestId: string, actionId: string, paid: boolean) =>
    await run(
      {
        type: 'song_request.support',
        actionId,
        sessionHash: sessionOf(who),
        songRequestId,
        ...(paid ? { handleHash: handleOf(who) } : {}),
      },
      guest(),
    )

  /** This guest's own `song_supports` row, as the database holds it. */
  const supportRowsOf = async (songRequestId: string, who: string) =>
    await rows(
      `select action_id, payment_id, withdrawn_at from restro.song_supports
         where song_request_id = $1 and guest_session_hash = $2`,
      [songRequestId, sessionOf(who)],
    )

  const withdraw = async (who: string, songRequestId: string) =>
    await accepted(
      { type: 'song_request.withdraw', sessionHash: sessionOf(who), songRequestId },
      guest(),
    )

  /** A new song for one test, so a test that runs many times never asks for the same one twice. */
  async function freshSong(): Promise<string> {
    const id = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`, `${id} Song`],
    )
    songs.set(id, id)
    return id
  }

  /**
   * The provider's answer that this guest's hold stands (#747), set by hand as the worker's check
   * would. A `song_supports` row whose card was never entered stays `priced`: the abandoned tap.
   */
  async function stands(who: string, songRequestId: string, state = 'held') {
    const done = await world.owner.query(
      `update restro.payments set state = $3
         where id = (select payment_id from restro.song_supports
                      where song_request_id = $1 and guest_session_hash = $2)`,
      [songRequestId, sessionOf(who), state],
    )
    expect(done.rowCount).toBe(1)
  }

  const indexIn = async (id: string) => {
    const at = (await readQueue()).queue.map((row) => row.id).indexOf(id)
    expect(at, `${id} is not in the queue`).toBeGreaterThanOrEqual(0)
    return at
  }

  /** What the request's own row says, which is what the queue is ordered by. */
  const supportersOf = async (songRequestId: string) => {
    const [row] = await rows('select supporters from restro.song_requests where id = $1', [
      songRequestId,
    ])
    return row?.supporters as number
  }

  /** Every payment row behind a request, and the money they add up to (rule 8: minor units). */
  const moneyOf = async (songRequestId: string) => {
    const [row] = await rows(
      `select count(*)::int as rows, coalesce(sum(amount_minor), 0)::int as total
         from restro.payments where song_request_id = $1`,
      [songRequestId],
    )
    return { rows: row?.rows as number, total: row?.total as number }
  }

  const readQueue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-popularity' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-popularity')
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
        [id, `ref-${id}`, `${title} Song`],
      )
      songs.set(title, id)
    }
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
        // #751's nights are free ones, which a venue may turn on (D162). Every other test in this
        // file asks, first or second, with a price, which this setting does not touch.
        freeRequestsOn: true,
        greetingsOn: true,
        releaseMinutes: 90,
        // The cooldown is not what this file is about, so it is as short as a venue can make it: the
        // DJ's undo minute, which 0 still waits (D209).
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    parked = await ask('park', 'Park')
    await confirmCard(world, parked, sessionOf('park'))
    const [park] = await rows('select status from restro.song_requests where id = $1', [parked])
    expect(park).toMatchObject({ status: 'with_dj' })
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

  it('orders by the standing amount, not by every payment row ever opened (D193)', async () => {
    // Three guests touch this one. Bob pays twice (they take their ask back and ask for it
    // again, each time their own hold), and Cid takes theirs back and stays away.
    const richer = await ask('ann', 'Guests')
    expect((await support('bob', richer)).status).toBe('accepted')
    await withdraw('bob', richer)
    expect((await support('bob', richer)).status).toBe('accepted')
    expect((await support('cid', richer)).status).toBe('accepted')
    await withdraw('cid', richer)

    // Two guests have asked for it: Ann, who asked, and Bob. Four holds were opened along the way.
    expect(await supportersOf(richer)).toBe(2)
    const rich = await moneyOf(richer)
    expect(rich).toEqual({ rows: 4, total: 2000 })
    await stands('ann', richer)
    await stands('bob', richer)
    const supports = await rows(
      `select guest_session_hash, withdrawn_at from restro.song_supports
         where song_request_id = $1`,
      [richer],
    )
    expect(supports).toHaveLength(3)
    expect(supports.filter((row) => row.withdrawn_at === null)).toHaveLength(2)

    // Three different guests behind this one, asked later, with less money opened and fewer rows
    // behind it, and more money standing: 1500 against the 1000 that stands behind the first.
    const popular = await ask('dee', 'Three')
    expect((await support('eli', popular)).status).toBe('accepted')
    expect((await support('fay', popular)).status).toBe('accepted')
    for (const who of ['dee', 'eli', 'fay']) await stands(who, popular)
    expect(await supportersOf(popular)).toBe(3)
    const poor = await moneyOf(popular)
    expect(poor).toEqual({ rows: 3, total: 1500 })
    expect(poor.total).toBeLessThan(rich.total)
    expect(poor.rows).toBeLessThan(rich.rows)

    // And it is the one in front: the standing amount leads, and the 1000 of holds that were let
    // go along the way never counted.
    const queue = (await readQueue()).queue.map((row) => row.id)
    expect(queue.indexOf(popular)).toBeLessThan(queue.indexOf(richer))
    expect(queue.indexOf(popular)).toBeGreaterThanOrEqual(0)
  })

  it('takes no money from a second ask that loses its race: two taps at once open one hold', async () => {
    const requestId = await ask('gus', 'Race')
    const before = await moneyOf(requestId)

    // Both taps are in flight together. The night's row is the first lock of every song command, so
    // the one that gets there second reads the first one's `song_supports` row and refuses it.
    const both = await Promise.all([support('hal', requestId), support('hal', requestId)])
    const codes = both.map((result) =>
      result.status === 'accepted' ? 'accepted' : (result as { code: string }).code,
    )
    expect(codes.filter((code) => code === 'accepted')).toHaveLength(1)
    expect(codes.filter((code) => code === 'already_supporting')).toHaveLength(1)

    // One guest, one hold. Whichever side won, the other took nothing.
    const after = await moneyOf(requestId)
    expect(after.rows).toBe(before.rows + 1)
    expect(after.total).toBe(before.total + 500)
    expect(await supportersOf(requestId)).toBe(2)
    const mine = await rows(
      `select payment_id, withdrawn_at from restro.song_supports
         where song_request_id = $1 and guest_session_hash = $2`,
      [requestId, sessionOf('hal')],
    )
    expect(mine).toHaveLength(1)
    expect(mine[0]?.withdrawn_at).toBeNull()
  })

  it('takes no money for a second ask on a request that has already left', async () => {
    const gone = await ask('ivy', 'Settled')
    await withdraw('ivy', gone)
    const [row] = await rows('select status, settled_at from restro.song_requests where id = $1', [
      gone,
    ])
    expect(row?.status).toBe('withdrawn')
    expect(row?.settled_at).not.toBeNull()
    const before = await moneyOf(gone)

    const refused = await support('jon', gone)
    expect(refused).toMatchObject({ status: 'refused', code: 'request_settled' })
    // Nothing was written: no hold, and no `song_supports` row to release later.
    expect(await moneyOf(gone)).toEqual(before)
    const supports = await rows(
      'select 1 from restro.song_supports where song_request_id = $1 and guest_session_hash = $2',
      [gone, sessionOf('jon')],
    )
    expect(supports).toEqual([])
  })

  it('leaves a request with the DJ where it is while the queue below it reorders (D164)', async () => {
    const lower = await ask('kim', 'Lower')
    const upper = await ask('lee', 'Upper')
    await stands('kim', lower)
    await stands('lee', upper)
    // Asked later and behind, until two more guests have asked for it.
    let read = await readQueue()
    expect(read.queue.map((row) => row.id).indexOf(lower)).toBeLessThan(
      read.queue.map((row) => row.id).indexOf(upper),
    )
    expect(read.set.map((row) => row.id)).toEqual([parked])

    expect((await support('mia', upper)).status).toBe('accepted')
    expect((await support('nel', upper)).status).toBe('accepted')
    await stands('mia', upper)
    await stands('nel', upper)

    read = await readQueue()
    const ids = read.queue.map((row) => row.id)
    expect(ids.indexOf(upper)).toBeLessThan(ids.indexOf(lower))
    // The set is untouched: the request with the DJ neither moved nor came back out of it, and the
    // queue the guests read never contains it.
    expect(read.set.map((row) => row.id)).toEqual([parked])
    expect(ids).not.toContain(parked)
    const [park] = await rows('select status from restro.song_requests where id = $1', [parked])
    expect(park).toMatchObject({ status: 'with_dj' })
  })

  // ---- #747 Part A: a second ask moves the order only once it is real ---------------------------

  it('counts a tap that never became a hold as a guest, and does not move the song up (#747)', async () => {
    const first = await ask('v1', await freshSong())
    await stands('v1', first)
    const second = await ask('v2', await freshSong())
    await stands('v2', second)
    // Both have one real guest and the first asked earlier. Two guests tap "Ask for it too" on the
    // second and never enter a card: it shows three guests behind it, and is no nearer the front.
    expect((await support('v3', second)).status).toBe('accepted')
    expect((await support('v4', second)).status).toBe('accepted')
    expect(await supportersOf(second)).toBe(3)
    expect(await indexIn(first)).toBeLessThan(await indexIn(second))
    // Money is not what is read: those two taps each opened a priced payment row.
    expect((await moneyOf(second)).total).toBe(1500)

    // His hold stands after all: that one counts, and the song moves up.
    await stands('v3', second)
    expect(await supportersOf(second)).toBe(3)
    expect(await indexIn(first)).toBeGreaterThan(await indexIn(second))
  })

  it('keeps a paid ask out of the queue until its own hold stands, and then in the order of its ask (#747, D207)', async () => {
    const paid = await ask('w1', await freshSong())
    await stands('w1', paid)
    const unpaid = await ask('w2', await freshSong())
    // Asked later and not paid yet: not refused, one guest, and not in the queue at all.
    expect(await supportersOf(unpaid)).toBe(1)
    expect((await readQueue()).queue.map((row) => row.id)).not.toContain(unpaid)

    // Asked earlier than the other, so once both are real the tie goes to the earlier ask.
    await stands('w2', unpaid)
    expect(await indexIn(paid)).toBeLessThan(await indexIn(unpaid))
  })

  it('moves a free song up by the number of guests who asked for it, and a paid one by money (D193)', async () => {
    // Nothing is paid on a free song, so the guests who asked for it are what orders the free block
    // (D193); only the paid block is ordered by the amount.
    const solo = await askFree('x1', await freshSong())
    const crowd = await askFree('x2', await freshSong())
    for (const who of ['x3', 'x4']) {
      expect((await supportTap(who, crowd, randomUUID(), false)).status).toBe('accepted')
    }
    expect(await moneyOf(crowd)).toEqual({ rows: 0, total: 0 })
    expect(await supportersOf(crowd)).toBe(3)
    // The crowd asked later and still leads: three guests against one.
    expect(await indexIn(crowd)).toBeLessThan(await indexIn(solo))
  })

  it('leaves a withdrawn `song_supports` row out of the standing amount (#747, D193)', async () => {
    const first = await ask('y1', await freshSong())
    await stands('y1', first)
    expect((await support('y2', first)).status).toBe('accepted')
    await stands('y2', first)
    const second = await ask('y3', await freshSong())
    await stands('y3', second)
    for (const who of ['y4', 'y5']) {
      expect((await support(who, second)).status).toBe('accepted')
      await stands(who, second)
    }
    // Counting the money taken back, the later request would hold 2000 against 1000 and lead.
    await withdraw('y5', second)
    expect(await supportersOf(first)).toBe(2)
    expect(await supportersOf(second)).toBe(2)
    expect(await indexIn(first)).toBeLessThan(await indexIn(second))
  })

  it('leaves a withdrawn `song_supports` row out of the free block count (#747, D193)', async () => {
    const first = await askFree('y6', await freshSong())
    expect((await supportTap('y7', first, randomUUID(), false)).status).toBe('accepted')
    const second = await askFree('y8', await freshSong())
    for (const who of ['y9', 'y10']) {
      expect((await supportTap(who, second, randomUUID(), false)).status).toBe('accepted')
    }
    // Counting the `song_supports` row taken back, the later request would have three and lead.
    await withdraw('y10', second)
    expect(await indexIn(first)).toBeLessThan(await indexIn(second))
  })

  it('does not count a hold that is being let go (#747)', async () => {
    const first = await ask('z1', await freshSong())
    await stands('z1', first)
    const second = await ask('z2', await freshSong())
    await stands('z2', second)
    expect((await support('z3', second)).status).toBe('accepted')
    await stands('z3', second)
    expect(await indexIn(second)).toBeLessThan(await indexIn(first))
    await stands('z3', second, 'cancelling')
    expect(await indexIn(first)).toBeLessThan(await indexIn(second))
  })

  it('shows a guest their own payment, so a lost answer leaves them at the card form (#747)', async () => {
    const requestId = await ask('l1', await freshSong())
    await stands('l1', requestId)
    expect((await support('l2', requestId)).status).toBe('accepted')
    const mine = async (who: string) => {
      const read = await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf(who),
      })
      return read?.mine.find((row) => row.id === requestId)
    }
    // The asker's hold stands. The guest's never answered: their own row says so, not the asker's.
    expect(await mine('l1')).toMatchObject({ moneyState: 'held', isFree: false })
    expect(await mine('l2')).toMatchObject({ moneyState: 'priced', isFree: false })
  })

  it('puts the song with more standing money first, and the earlier ask on a tie (property, D193, #946)', async () => {
    // One guest behind a song: how much their payment is for, and what became of it. Only a `standing`
    // one counts; a `withdrawn` guest took their ask back and an `abandoned` one never entered a
    // card. Both get money too, so a sum that read every payment row of the song would be caught.
    const guestOf = fc.record({
      kind: fc.constantFrom('standing', 'standing', 'withdrawn', 'abandoned'),
      amount: fc.constantFrom(500, 1000, 1500),
      decoy: fc.integer({ min: 0, max: 100_000 }),
    })
    // The guest count is free to vary and is not what decides: three guests of 500 tie one of 1500.
    const songOf = fc.record({
      asker: fc.constantFrom(500, 1000, 1500),
      guests: fc.array(guestOf, { minLength: 0, maxLength: 4 }),
    })
    const amountOf = async (guestHash: string, requestId: string, minor: number) => {
      await world.owner.query(
        `update restro.payments set amount_minor = $3
           where id = (select payment_id from restro.song_supports
                        where song_request_id = $1 and guest_session_hash = $2)`,
        [requestId, guestHash, minor],
      )
    }
    type SongSpec = { asker: number; guests: { kind: string; amount: number; decoy: number }[] }
    const build = async (tag: string, spec: SongSpec) => {
      const asker = `${tag}-a`
      const id = await ask(asker, await freshSong())
      await stands(asker, id)
      await amountOf(sessionOf(asker), id, spec.asker)
      for (const [i, one] of spec.guests.entries()) {
        const who = `${tag}-${i}`
        expect((await support(who, id)).status).toBe('accepted')
        if (one.kind === 'abandoned') {
          // Its card was never entered: the payment stays `priced`.
          await amountOf(sessionOf(who), id, one.amount + one.decoy)
          continue
        }
        await stands(who, id)
        if (one.kind === 'standing') {
          await amountOf(sessionOf(who), id, one.amount)
        } else {
          await amountOf(sessionOf(who), id, one.amount + one.decoy)
          await withdraw(who, id)
        }
      }
      return id
    }
    /** What stands behind a request, summed from the rows as they are now. */
    const standingOf = async (id: string) => {
      const [row] = await rows(
        `select coalesce(sum(p.amount_minor), 0)::int as total
           from restro.song_supports s join restro.payments p on p.id = s.payment_id
          where s.song_request_id = $1 and s.withdrawn_at is null
            and p.state in ('held', 'captured')`,
        [id],
      )
      return row?.total as number
    }
    await fc.assert(
      fc.asyncProperty(songOf, songOf, async (first, second) => {
        const tag = randomUUID().slice(0, 8)
        // `earlier` is asked first and so wins every tie.
        const earlier = await build(`po-${tag}`, first)
        const later = await build(`pl-${tag}`, second)
        const [a, b] = [await standingOf(earlier), await standingOf(later)]
        const expected = b > a ? [later, earlier] : [earlier, later]
        const queue = (await readQueue()).queue.map((row) => row.id)
        const ids = queue.filter((id) => id === earlier || id === later)
        expect(ids, `standing ${a} against ${b}`).toEqual(expected)
      }),
      { numRuns: 12 },
    )
  }, 240_000)

  it('answers the same tap twice on a free request instead of refusing it (#751)', async () => {
    const free = await askFree('ona', 'Free')
    const [asked] = await rows(
      'select is_free, supporters from restro.song_requests where id = $1',
      [free],
    )
    expect(asked).toMatchObject({ is_free: true, supporters: 1 })

    const tap = randomUUID()
    const first = await supportTap('pim', free, tap, false)
    expect(first.status, JSON.stringify(first)).toBe('accepted')
    expect(await supportersOf(free)).toBe(2)

    // His phone lost that answer, so the same tap arrives again. Before `0071` this was refused
    // `already_supporting`, because the only way to a prior `song_supports` row was through its
    // payment and a free one has none. Now it is the `song_supports` row they already made.
    const again = await supportTap('pim', free, tap, false)
    expect(again, JSON.stringify(again)).toMatchObject({ status: 'accepted' })
    expect((again as { details: Record<string, unknown> }).details).toMatchObject({
      songRequestId: free,
      supported: true,
      repeated: true,
    })

    // One row, carrying that tap's own id and no payment, and the count never moved.
    const mine = await supportRowsOf(free, 'pim')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ action_id: tap, payment_id: null, withdrawn_at: null })
    expect(await supportersOf(free)).toBe(2)
    // A free `song_supports` row holds nothing: neither tap opened a payment row (D162).
    expect(await moneyOf(free)).toEqual({ rows: 0, total: 0 })
  })

  it('never puts back a `song_supports` row the guest took away, when its tap is replayed (#751)', async () => {
    const free = await askFree('rex', 'Taken')
    const tap = randomUUID()
    expect((await supportTap('sam', free, tap, false)).status).toBe('accepted')
    expect(await supportersOf(free)).toBe(2)
    await withdraw('sam', free)
    expect(await supportersOf(free)).toBe(1)

    // The stale tap arrives after they have taken their ask back. The row is one per guest per
    // request, so falling through here would insert straight over the withdrawal and hand him a
    // `song_supports` row they gave up. It is answered from the row as it stands and goes no
    // further.
    const stale = await supportTap('sam', free, tap, false)
    expect(stale, JSON.stringify(stale)).toMatchObject({ status: 'accepted' })
    expect((stale as { details: Record<string, unknown> }).details).toMatchObject({
      songRequestId: free,
      supported: false,
      repeated: true,
    })
    const mine = await supportRowsOf(free, 'sam')
    expect(mine).toHaveLength(1)
    expect(mine[0]?.withdrawn_at).not.toBeNull()
    expect(await supportersOf(free)).toBe(1)

    // They decide to ask for it again, which reuses that one row, and the newest tap's id goes
    // onto it: a lost answer to *this* tap is the one a repeat is safe for.
    const second = randomUUID()
    expect((await supportTap('sam', free, second, false)).status).toBe('accepted')
    expect(await supportersOf(free)).toBe(2)
    const again = await supportTap('sam', free, second, false)
    expect((again as { details: Record<string, unknown> }).details).toMatchObject({
      songRequestId: free,
      supported: true,
      repeated: true,
    })
    expect(await supportRowsOf(free, 'sam')).toHaveLength(1)
    expect(await supportersOf(free)).toBe(2)

    // And the limit the column's own comment states, pinned rather than left to be discovered: the
    // first tap's id is no longer on the row, so a replay of it that arrives now finds nothing and
    // is refused. Closing that would take a row per tap, which is not worth a table.
    expect(await supportTap('sam', free, tap, false)).toMatchObject({
      status: 'refused',
      code: 'already_supporting',
    })
    expect(await supportersOf(free)).toBe(2)
  })

  it('leaves the paying guest where they were: two taps of one second ask, one hold (#751)', async () => {
    const paid = await ask('tom', 'Paid')
    const before = await moneyOf(paid)
    const tap = randomUUID()
    expect((await supportTap('uma', paid, tap, true)).status).toBe('accepted')
    const after = await moneyOf(paid)
    expect(after).toEqual({ rows: before.rows + 1, total: before.total + 500 })

    // The same tap again, with a fresh handle its page minted: the repeat owns no new payment, so
    // the handle is not taken up and no second hold is opened (#528).
    const again = await supportTap('uma', paid, tap, true)
    expect(again, JSON.stringify(again)).toMatchObject({ status: 'accepted' })
    expect((again as { details: Record<string, unknown> }).details).toMatchObject({
      songRequestId: paid,
      supported: true,
      repeated: true,
    })
    expect(await moneyOf(paid)).toEqual(after)
    const mine = await supportRowsOf(paid, 'uma')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ action_id: tap })
    expect(mine[0]?.payment_id).not.toBeNull()
    expect(await supportersOf(paid)).toBe(2)
  })
})
