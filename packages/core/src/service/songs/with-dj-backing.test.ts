// Joining a song the DJ already has (#1022, D200; reworked for D203 by #1086), on a real Postgres
// as the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every integration
// test of this folder is.
//
// **What D200 decided.** Martin, 12-10, asked whether "no need to pay" covers every song already
// with the DJ or only one asked for free: **"Every song with DJ"**. So a guest who taps to join one
// is charged nothing for the song, however it was asked for; the tap is recorded as a free backing
// (D200's lead call), and a greeting to go with it is what is sold instead.
//
// **What D203 changed.** That greeting is no longer a field on anybody's row: it is **its own
// order**, with its own request row, its own price, its own hold and its own mark, naming the song
// it asks to be read with (`attached_to_id`). So the tap carries no words at all, there is no
// greeting state on a song or a backing to answer, and the DJ's said-mark on the greeting is what
// sells it. The money path this file pins is that separation: one order's mark never reaches
// another order's hold, in either direction.
//
// **The release window.** A greeting is money of its own, so it carries its own window from its own
// payment and the song keeps the one its ask gave it (D203: one clock, no second number). The rule
// that only a payment still alive moves a request's window (#1024) is pinned here on the path that
// still has two payments on one request: a song still waiting that a second guest paid for (D199).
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

/** The venue's release window here: not the default, so no assertion can pass by reading 90. */
const WINDOW_MINUTES = 60

/** The song's price and the greeting's, both this file's own numbers. */
const SONG_MINOR = 500
const GREETING_MINOR = 300

/** What a guest types; the words themselves never leave the backend (rule 3). */
const WORDS = 'Happy birthday, Mira'

describe.skipIf(!hasDatabase)('joining a song the DJ already has (as the restro_app role)', () => {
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

  /** A song no other test of this file uses, so no ask ever lands on another test's request. */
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

  /** One tap of a guest's phone on a song: the free door, or the paid one with its handle hash. */
  const tap = (who: string, songId: string, options: { readonly free?: boolean } = {}) =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(options.free === true ? { free: true } : { handleHash: handleOf(who) }),
      },
      guest(),
    )
  const tapAccepted = async (
    who: string,
    songId: string,
    options: { readonly free?: boolean } = {},
  ) => {
    const result = await tap(who, songId, options)
    expect(result.status, `${who} taps: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  /**
   * A greeting ordered from the offer the tap's answer carried (D203, #1065 point 2), through the
   * real command: its own words, the song it asks to be read with, this guest's session, and **no
   * amount** — what a greeting costs is the command's own read of the venue's price when it runs
   * (D197). The handle is minted every time, as the guest's page mints one for every order, and the
   * command leaves it unused where the venue gives greetings away.
   */
  const orderGreeting = (
    who: string,
    attachedToId: string | null,
    words: string = WORDS,
    options: { readonly receiptEmail?: string; readonly actionId?: string } = {},
  ) =>
    run(
      {
        type: 'song_request.order_greeting',
        actionId: options.actionId ?? randomUUID(),
        sessionHash: sessionOf(who),
        greetingText: words,
        handleHash: handleOf(who),
        ...(attachedToId === null ? {} : { attachedToId }),
        ...(options.receiptEmail === undefined ? {} : { receiptEmail: options.receiptEmail }),
      },
      guest(),
    )
  /** The same order, with its own request id taken out of the answer: a greeting is an order. */
  const orderedGreeting = async (
    who: string,
    attachedToId: string | null,
    words: string = WORDS,
    options: { readonly receiptEmail?: string; readonly actionId?: string } = {},
  ) => {
    const result = await orderGreeting(who, attachedToId, words, options)
    expect(result.status, `${who} orders a greeting: ${JSON.stringify(result)}`).toBe('accepted')
    const details = (result as { details: Record<string, unknown> }).details
    return { ...details, id: details.songRequestId as string }
  }

  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select kind, is_free, amount_minor::int as amount_minor, price_id, supporters, status,
                greeting_text, attached_to_id, reason, asked_at, release_by, settled_at
           from restro.song_requests where id = $1`,
        [id],
      )
    )[0] as {
      kind: string
      is_free: boolean
      amount_minor: number
      price_id: string | null
      supporters: number
      status: string
      greeting_text: string | null
      attached_to_id: string | null
      reason: string | null
      asked_at: Date
      release_by: Date | null
      settled_at: Date | null
    }
  const supportRow = async (id: string, who: string) =>
    (
      await rows(
        `select id, is_free, amount_minor::int as amount_minor, payment_id, receipt_email,
                withdrawn_at
           from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0] as
      | {
          id: string
          is_free: boolean
          amount_minor: number
          payment_id: string | null
          receipt_email: string | null
          withdrawn_at: Date | null
        }
      | undefined
  /** One request as a guest's own page reads it, or undefined where that guest has no row on it. */
  const mineRow = async (id: string, who: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    return read?.mine.find((row) => row.id === id)
  }

  /** The payment row opened for one guest's tap, reached through their own `song_supports` row. */
  const paymentOf = async (id: string, who: string) =>
    (
      await rows(
        `select p.id, p.amount_minor::int as amount_minor, p.currency, p.state, p.created_at
           from restro.payments p
           join restro.song_supports s
             on s.tenant_id = p.tenant_id and s.payment_id = p.id
          where s.song_request_id = $1 and s.guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0] as { id: string; amount_minor: number; currency: string; state: string; created_at: Date }
  const paymentCount = async (id: string) =>
    (
      await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [id])
    )[0]?.n

  /** This guest's hold, taken to the card form's step and then read back by the worker as held. */
  async function held(songRequestId: string, who: string) {
    const payment = await paymentOf(songRequestId, who)
    if (payment.state === 'held') return payment
    const ref = `sim_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `update restro.payments set state = 'awaiting_guest', provider_payment_ref = $2 where id = $1`,
      [payment.id, ref],
    )
    await accepted(
      {
        type: 'songs.hold_checked',
        paymentId: payment.id,
        reading: {
          ref,
          status: 'held',
          needsGuestAction: false,
          currency: payment.currency,
          amountMinor: payment.amount_minor,
          heldMinor: payment.amount_minor,
          capturedMinor: 0,
          captureBefore: null,
          threeDs: null,
          authorisationCode: null,
          // No card key: the same-card rule compares nothing, so these tests are about the money
          // and the window alone (#747).
          cardKey: null,
        },
      },
      worker(),
    )
    return payment
  }

  /** The mark's undo window pushed into the past, so the worker's step is due (D164). */
  const undoRunOut = async (id: string) => {
    await world.owner.query(
      "update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1",
      [id],
    )
  }

  /**
   * The DJ's set and the queue, emptied: every test below starts from a night with nothing open. By
   * hand and not by the DJ's marks, which reach nothing a guest has not paid for yet (D207).
   */
  async function clearNight() {
    await world.owner.query(
      'update restro.song_awaiting set left_at = now() where venue_id = $1 and left_at is null',
      [world.venueId],
    )
    await world.owner.query(
      `update restro.song_requests
          set status = 'swept', reason = 'night_ended', settled_at = now(), release_by = null
        where venue_id = $1 and settled_at is null`,
      [world.venueId],
    )
  }

  /** How many requests the DJ holds right now. */
  const awaiting = async () =>
    (
      await rows(
        'select count(*)::int as n from restro.song_awaiting where venue_id = $1 and left_at is null',
        [world.venueId],
      )
    )[0]?.n

  /**
   * A song the DJ already has: the night is emptied, the set is as wide as a venue may set it, so
   * the ask is promoted the moment it is made — or, asked as paid, the moment its card is confirmed
   * (D207) — by the queue filling itself and no test's hand (D164). The status is asserted, so nothing below can pass against a song that is still waiting.
   */
  async function withDj(who: string, free: boolean) {
    await clearNight()
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 20 }, person(ownerId))
    const songId = await freshSong()
    const details = await tapAccepted(who, songId, free ? { free: true } : {})
    const id = details.songRequestId as string
    if (!free) await held(id, who)
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj' })
    return { id, songId }
  }

  /**
   * A song still **waiting**, for the cases that must not change: the set is shrunk to one and a
   * parker takes that one slot, so the song below has nowhere to be promoted to.
   */
  async function waiting(who: string, free: boolean) {
    await clearNight()
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    await tapAccepted('parker', await freshSong(), { free: true })
    expect(await awaiting()).toBe(1)
    const songId = await freshSong()
    const details = await tapAccepted(who, songId, free ? { free: true } : {})
    const id = details.songRequestId as string
    expect(await requestRow(id)).toMatchObject({ status: 'waiting' })
    return { id, songId }
  }

  /** The venue's prices: the song's, and the greeting's or none at all (D203's one price). */
  const setPrice = (greetingMinor: number | null) =>
    accepted(
      {
        type: 'song_prices.set',
        requestMinor: SONG_MINOR,
        greetingMinor,
      },
      person(ownerId),
    )

  const minutesAfter = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000)
  /** The ask pushed into the past, as a song asked at the start of the night would be. */
  async function askedMinutesAgo(id: string, minutes: number) {
    await world.owner.query(
      `update restro.song_requests
          set asked_at = now() - make_interval(mins => $2),
              release_by = now() - make_interval(mins => $2) + make_interval(mins => $3)
        where id = $1`,
      [id, minutes, WINDOW_MINUTES],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-with-dj')
    ownerId = await world.addUser('owner')
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djId)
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
    await setPrice(GREETING_MINOR)
    // Greetings on, so there is something to sell in the song's place (D169, D203); the second door
    // open, so a free ask exists at a priced venue at all (D196); the cap wide, so no test meets it
    // by accident.
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        greetingsOn: true,
        freeRequestsPerGuest: 20,
        releaseMinutes: WINDOW_MINUTES,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    const [opened] = await rows('select service_date::text as day from restro.song_nights')
    night = opened?.day as string
    expect(night).toMatch(/^\d{4}-\d{2}-\d{2}$/)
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

  // **The case the ticket exists for**, on a song asked for free: the tap takes nothing, opens no
  // payment and no card step, and is written down as a free backing all the same.
  it('takes no money for a song the DJ has that was asked for free, and records the backing', async () => {
    const { id, songId } = await withDj('anna', true)

    const details = await tapAccepted('boris', songId)
    // `free` is what decides whether the door above hands out a payment handle (#528): nothing was
    // opened, so none is owed. `withDj` is what says the DJ already has the song.
    expect(details).toMatchObject({ songRequestId: id, supported: true, free: true, withDj: true })

    expect(await supportRow(id, 'boris')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    // Not one payment row on the whole request, and the song itself is untouched: same kind, same
    // amount, still with the DJ, with this guest counted among those who asked for it.
    expect(await paymentCount(id)).toBe(0)
    expect(await requestRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'with_dj',
      supporters: 2,
    })
    // And it shows among their own requests, which is why the tap is recorded at all (D200).
    expect(await mineRow(id, 'boris')).toMatchObject({ status: 'with_dj', ownFree: true })
  })

  // **The half Martin's answer widened** ("Every song with DJ"): the same song paid for by the
  // guest who asked for it, joined by a second guest, who is still charged nothing.
  it('takes no money for a song the DJ has that was paid for, which stays a paid request', async () => {
    const { id, songId } = await withDj('clara', false)
    await held(id, 'clara')

    const details = await tapAccepted('dimo', songId)
    expect(details).toMatchObject({ supported: true, free: true, withDj: true })

    expect(await supportRow(id, 'dimo')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    // The asker's own payment is the only one, and the song keeps its block and its amount: a free
    // joiner adds nothing to the total paid (D193), so nothing about the paid order moves.
    expect(await paymentCount(id)).toBe(1)
    expect(await requestRow(id)).toMatchObject({
      is_free: false,
      amount_minor: SONG_MINOR,
      status: 'with_dj',
      supporters: 2,
    })
  })

  // **Payments already on the song are untouched** (D200 on D166): the hold taken while it waited
  // still captures when the DJ marks it played (D163), with a free joiner on it.
  it('captures a hold already on a song the DJ has when it is played, free joiner and all', async () => {
    const { id, songId } = await withDj('elena', false)
    const payment = await held(id, 'elena')
    await tapAccepted('filip', songId)

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    // The sixty seconds to undo the mark, pushed into the past: nothing of a guest's money moves
    // while they run (D164).
    await undoRunOut(id)

    await accepted(
      { type: 'songs.capture_hold', paymentId: payment.id, capturedMinor: SONG_MINOR },
      worker(),
    )
    expect(await paymentOf(id, 'elena')).toMatchObject({
      state: 'captured',
      amount_minor: SONG_MINOR,
    })
  })

  /**
   * **The ask carries no words at all** (D203): a greeting is its own order, so there is no field
   * on the ask for one and the command's own schema is where that ends. The scene D200 worried
   * about — a guest with a saved card typing a greeting and tapping, charged an amount no form
   * quoted — cannot be expressed any more.
   */
  it('refuses an ask that carries words, and records a plain tap as the join it is', async () => {
    const { id, songId } = await withDj('wanda', true)

    expect(
      await run(
        {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf('xenia'),
          songId,
          handleHash: handleOf('xenia'),
          greetingText: WORDS,
        },
        guest(),
      ),
    ).toMatchObject({ status: 'refused', code: 'invalid_command' })
    expect(await supportRow(id, 'xenia')).toBeUndefined()

    // The tap without them is the join, and it holds nothing.
    const details = await tapAccepted('xenia', songId)
    expect(details).toMatchObject({ supported: true, free: true, withDj: true })
    expect(await supportRow(id, 'xenia')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    expect(await paymentCount(id)).toBe(0)
    // The song itself is untouched, as every tap on the DJ's set leaves it (D164, D200), and it
    // carries no words of anybody's.
    expect(await requestRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'with_dj',
      greeting_text: null,
    })
  })

  // **The greeting sold in the song's place** (D199, D200, D203): its own order at the venue's
  // greeting price, naming the song the guest has just joined. The tap above held nothing; this
  // order is what holds, and the two halves are one scene read in order.
  it('holds the greeting’s price on its own order, and leaves the song it names alone', async () => {
    const { id, songId } = await withDj('gabi', true)
    await tapAccepted('hris', songId)

    const greeting = await orderedGreeting('hris', id)
    expect(greeting).toMatchObject({ free: false, amountMinor: GREETING_MINOR })

    // Its own request row: a greeting's kind, no song of its own, the song it asks to be read with.
    expect(await requestRow(greeting.id)).toMatchObject({
      kind: 'greeting',
      is_free: false,
      amount_minor: GREETING_MINOR,
      status: 'waiting',
      greeting_text: WORDS,
      attached_to_id: id,
    })
    expect(await supportRow(greeting.id, 'hris')).toMatchObject({
      is_free: false,
      // `amount_minor` alone says what this hold is for, now that a greeting is its own order:
      // no share of it is kept back for anything else, and the column that recorded one is gone
      // (#1119).
      amount_minor: GREETING_MINOR,
    })
    expect(await paymentOf(greeting.id, 'hris')).toMatchObject({
      amount_minor: GREETING_MINOR,
      currency: 'EUR',
      state: 'priced',
    })
    // The song is not touched by it: the money is the greeting's own order's, so the request stays
    // the free one it was asked as and is not moved to the paid block (D200, D203).
    expect(await requestRow(id)).toMatchObject({
      kind: 'song',
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'with_dj',
      greeting_text: null,
    })
    expect(await paymentCount(id)).toBe(0)
    // Their own row on the song stays the free join it was: the greeting's money is on the
    // greeting's order and nowhere else.
    expect(await supportRow(id, 'hris')).toMatchObject({ is_free: true, amount_minor: 0 })
  })

  // **The order the offer's button makes, on the state the ask refuses** (#1062's first merge
  // gate). The guest's join is already written by the tap that offered this, so the ask has nothing
  // to give them: it refuses the second tap as `already_supporting`, which is why the offer's
  // button cannot be the ask's. Both halves are driven on one session here, so the contrast is read
  // from the live commands rather than from a comment about them.
  it('refuses a joiner’s second tap, and takes the same words as a greeting order', async () => {
    const { id, songId } = await withDj('mitko', true)
    await tapAccepted('nadia', songId)

    expect(await tap('nadia', songId)).toMatchObject({
      status: 'refused',
      code: 'already_supporting',
    })

    const greeting = await orderedGreeting('nadia', id)
    expect(greeting).toMatchObject({ free: false, amountMinor: GREETING_MINOR })
    expect(await requestRow(greeting.id)).toMatchObject({
      greeting_text: WORDS,
      attached_to_id: id,
      amount_minor: GREETING_MINOR,
    })
  })

  // **The address, and the one expression that decides it** (D189 points 1, 2 and 8a; #1062's
  // second merge gate): a paid greeting keeps what the guest left for the provider's confirmation,
  // and a greeting the venue gives away keeps nothing — asserted on the row the worker reads, with
  // the address sent anyway, because the rule is the command's and not the screen's.
  it("keeps a paid greeting's address for the provider, and none where greetings are given away", async () => {
    const { id, songId } = await withDj('ognyan', true)
    await tapAccepted('plamen', songId)
    const paid = await orderedGreeting('plamen', id, WORDS, { receiptEmail: 'plamen@example.test' })
    expect(await supportRow(paid.id, 'plamen')).toMatchObject({
      is_free: false,
      amount_minor: GREETING_MINOR,
      receipt_email: 'plamen@example.test',
    })
    // The asker's own row on the song is not a party to this payment, so it keeps no address.
    expect(await supportRow(id, 'ognyan')).toMatchObject({ receipt_email: null })

    await setPrice(null)
    await accepted({ type: 'song_settings.set', freeGreetingsOn: true }, person(ownerId))
    try {
      const given = await withDj('radost', true)
      await tapAccepted('stefan', given.songId)
      const free = await orderedGreeting('stefan', given.id, WORDS, {
        receiptEmail: 'stefan@example.test',
      })
      expect(free).toMatchObject({ free: true, amountMinor: 0 })
      // No provider payment, so nothing to confirm and nothing kept — whatever the page sent and
      // whatever field it drew.
      expect(await supportRow(free.id, 'stefan')).toMatchObject({
        payment_id: null,
        receipt_email: null,
      })
      expect(await paymentCount(free.id)).toBe(0)
    } finally {
      await accepted({ type: 'song_settings.set', freeGreetingsOn: false }, person(ownerId))
      await setPrice(GREETING_MINOR)
    }
  })

  // **One tap, one order.** The same order again is a phone whose answer was lost, and finds its
  // own greeting rather than buying it twice; different words are a new order, because a refused
  // greeting is simply ordered again and there is no revision loop left to run (D203).
  it('orders the words once: the same tap again is taken, and other words are their own order', async () => {
    const { id, songId } = await withDj('iva', true)
    await tapAccepted('kalin', songId)
    const actionId = randomUUID()
    const first = await orderedGreeting('kalin', id, WORDS, { actionId })

    const again = await orderedGreeting('kalin', id, WORDS, { actionId })
    expect(again).toMatchObject({ songRequestId: first.id, repeated: true })
    expect(await paymentCount(first.id)).toBe(1)

    const second = await orderedGreeting('kalin', id, 'And one more thing')
    expect(second.id).not.toBe(first.id)
    expect(await requestRow(second.id)).toMatchObject({
      greeting_text: 'And one more thing',
      attached_to_id: id,
      amount_minor: GREETING_MINOR,
    })
    // Each order holds its own money once, and the first is untouched by the second.
    expect(await paymentCount(first.id)).toBe(1)
    expect(await paymentCount(second.id)).toBe(1)
  })

  // **The price is the venue's when the greeting is ordered, not the one the offer quoted** (D197,
  // as a join is: "what it costs is what asking costs tonight"). The page sends no amount and the
  // command reads the price itself, so a venue that re-prices while the guest types charges the
  // price it has now. Nothing here passes a figure in, which is what makes this a test of where the
  // amount came from.
  it('charges the venue’s greeting price as it stands when the greeting is ordered', async () => {
    const { id, songId } = await withDj('mila', true)
    await tapAccepted('niki', songId)
    await setPrice(GREETING_MINOR * 2)
    try {
      const greeting = await orderedGreeting('niki', id)
      expect(greeting).toMatchObject({ amountMinor: GREETING_MINOR * 2 })
      expect(await supportRow(greeting.id, 'niki')).toMatchObject({
        amount_minor: GREETING_MINOR * 2,
      })
      expect(await paymentOf(greeting.id, 'niki')).toMatchObject({
        amount_minor: GREETING_MINOR * 2,
      })
    } finally {
      await setPrice(GREETING_MINOR)
    }
  })

  // A guest may name only a song of their own: another guest's request is none of theirs (D165,
  // D203), and the refusal says nothing about whose it is.
  it('refuses a greeting attached to a song this guest has not joined', async () => {
    const { id, songId } = await withDj('olia', true)
    await tapAccepted('pena', songId)

    expect(await orderGreeting('rumen', id)).toMatchObject({
      status: 'refused',
      code: 'attachment_not_yours',
    })
    expect(await paymentCount(id)).toBe(0)
    // Nothing of theirs was written at all: no request, no row on the song they named.
    expect(await supportRow(id, 'rumen')).toBeUndefined()
    expect(
      await rows('select id from restro.song_requests where guest_session_hash = $1', [
        sessionOf('rumen'),
      ]),
    ).toEqual([])
  })

  // **The money path D203 names as the one most likely to go wrong**: two orders on one scene, and
  // each mark reaches its own hold and no other. The song is played and taken in full while the
  // greeting attached to it is refused and goes back whole.
  it('captures the song’s hold whole when the greeting attached to it is not read', async () => {
    const { id, songId } = await withDj('kiril', false)
    const askersPayment = await held(id, 'kiril')
    await tapAccepted('lora', songId)
    const greeting = await orderedGreeting('lora', id)
    const greetingsPayment = await held(greeting.id, 'lora')

    await accepted(
      { type: 'songs.mark_not_played', songRequestId: greeting.id, reason: 'not_for_tonight' },
      person(djId),
    )
    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    await undoRunOut(id)

    // The song's whole price: there is no greeting's share to keep back, the greeting being its own
    // order with its own hold (D203).
    await accepted(
      { type: 'songs.capture_hold', paymentId: askersPayment.id, capturedMinor: SONG_MINOR },
      worker(),
    )
    expect(await paymentOf(id, 'kiril')).toMatchObject({
      state: 'captured',
      amount_minor: SONG_MINOR,
    })
    // And nothing of the greeting's can be taken at all: a capture above what is due is refused
    // rather than written down.
    expect(
      await run(
        {
          type: 'songs.capture_hold',
          paymentId: greetingsPayment.id,
          capturedMinor: GREETING_MINOR,
        },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
    await accepted(
      { type: 'songs.release_hold', paymentId: greetingsPayment.id, reason: 'not_for_tonight' },
      worker(),
    )
    expect(await paymentOf(greeting.id, 'lora')).toMatchObject({
      state: 'released',
      amount_minor: GREETING_MINOR,
    })
  })

  // --- The DJ's side of a greeting ordered on a song they already have (D203) ------------------

  // What the DJ's screen is given: the greeting's own id and public fields, the song it names, and
  // no trace of the guest's session — the hash is the whole of their identity (D165) and never
  // leaves the backend (rule 3).
  it('gives the DJ’s screen the greeting’s own id, its words and what it names, never the session', async () => {
    const { id, songId } = await withDj('pavel', true)
    await tapAccepted('rosen', songId)
    const greeting = await orderedGreeting('rosen', id)
    await held(greeting.id, 'rosen')

    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-read' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    // Its own item among the greetings waiting to be read, naming the song the DJ has.
    expect(read.queue.greetings.map((row) => row.id)).toEqual([greeting.id])
    expect(read.queue.greetings[0]).toMatchObject({
      id: greeting.id,
      kind: 'greeting',
      greetingText: WORDS,
      attachedTo: { songRequestId: id },
    })
    // The song itself is in the DJ's set and stays there, and nothing of the guest's session is
    // read.
    expect(read.queue.set.map((row) => row.id)).toEqual([id])
    expect(JSON.stringify(read.queue)).not.toContain(sessionOf('rosen'))

    // Once read out it leaves the greetings waiting, and the song is where it was.
    await accepted({ type: 'songs.mark_played', songRequestId: greeting.id }, person(djId))
    const after = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-read' },
    })
    if (!after.ok) throw new Error(`refused: ${after.code}`)
    expect(after.queue.greetings).toEqual([])
    expect(after.queue.set.map((row) => row.id)).toEqual([id])
  })

  // **A refusal keeps the song in the DJ's set** (D200, D203): the greeting is its own order, so
  // there is nothing for its refusal to pull out of their set.
  it('keeps the song in the DJ’s set when the greeting attached to it is not read', async () => {
    const { id, songId } = await withDj('todor', true)
    await tapAccepted('veselin', songId)
    const greeting = await orderedGreeting('veselin', id)
    await held(greeting.id, 'veselin')

    await accepted(
      { type: 'songs.mark_not_played', songRequestId: greeting.id, reason: 'not_my_set' },
      person(djId),
    )
    expect(await requestRow(greeting.id)).toMatchObject({
      status: 'not_played',
      reason: 'not_my_set',
    })
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj', settled_at: null })
    expect(await awaiting()).toBe(1)
  })

  // The Log line names the greeting's own request and never the guest or the words (rule 3, D111,
  // D189 point 8): the mark on a greeting is logged as every mark is, under the order it ended.
  it('logs the greeting’s own mark under its own id, with nothing of the guest or the words', async () => {
    const { id, songId } = await withDj('zdravka', true)
    await tapAccepted('yordan', songId)
    const greeting = await orderedGreeting('yordan', id)
    await held(greeting.id, 'yordan')
    await accepted({ type: 'songs.mark_played', songRequestId: greeting.id }, person(djId))

    const log = await rows(
      `select kind, song_request_id, from_state, to_state, details, actor
         from restro.log_entries
        where venue_id = $1 and kind = 'song_request.status' and song_request_id = $2
        order by seq desc limit 1`,
      [world.venueId, greeting.id],
    )
    expect(log[0]).toMatchObject({
      song_request_id: greeting.id,
      from_state: 'waiting',
      to_state: 'played',
      actor: `user:${djId}`,
    })
    expect(JSON.stringify(log[0])).not.toContain(WORDS)
    expect(JSON.stringify(log[0])).not.toContain(sessionOf('yordan'))
    // The song it named is not marked by it: the greeting's mark is the greeting's alone.
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj' })
  })

  it('marks each order once: the same mark again is taken, the opposite one refused', async () => {
    const { id, songId } = await withDj('ani', true)
    await tapAccepted('bogdan', songId)
    const greeting = await orderedGreeting('bogdan', id)
    await held(greeting.id, 'bogdan')
    await accepted({ type: 'songs.mark_played', songRequestId: greeting.id }, person(djId))

    // The same tap again finds it done and says so, as a song's own mark does.
    expect(
      await run({ type: 'songs.mark_played', songRequestId: greeting.id }, person(djId)),
    ).toMatchObject({ status: 'accepted' })
    // The other way is refused: the order is settled, and the DJ's undo is the one way back.
    expect(
      await run(
        { type: 'songs.mark_not_played', songRequestId: greeting.id, reason: 'not_my_set' },
        person(djId),
      ),
    ).toMatchObject({ status: 'refused', code: 'request_settled' })
    expect(await requestRow(greeting.id)).toMatchObject({ status: 'played' })
  })

  // **Words nobody has read out are never sold** (D199's lead call on D163, D203): a greeting still
  // waiting when the song it names is played takes nothing, because the DJ may play a song they
  // already have before they have read the words that arrived after it.
  it('takes nothing of a greeting the DJ has not read when the song it names plays', async () => {
    const { id, songId } = await withDj('mira', true)
    await tapAccepted('nikola', songId)
    const greeting = await orderedGreeting('nikola', id)
    const payment = await held(greeting.id, 'nikola')

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    await undoRunOut(id)

    expect(
      await run(
        { type: 'songs.capture_hold', paymentId: payment.id, capturedMinor: GREETING_MINOR },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
    // It is still waiting for its own mark, and still holding its own money.
    expect(await requestRow(greeting.id)).toMatchObject({ status: 'waiting', settled_at: null })
  })

  // **Where the venue has set no greeting price and gives none away there is nothing to order**
  // (D196, D203): the song is still joined for nothing.
  it('refuses a greeting where the venue neither prices one nor gives it away, and still joins', async () => {
    await setPrice(null)
    try {
      const { id, songId } = await withDj('olga', true)

      const details = await tapAccepted('petar', songId)
      expect(details).toMatchObject({ free: true, withDj: true })
      expect(await supportRow(id, 'petar')).toMatchObject({ is_free: true, payment_id: null })
      expect(await paymentCount(id)).toBe(0)
      // And the order has nothing to sell: saying nothing about giving greetings away is saying no.
      expect(await orderGreeting('petar', id)).toMatchObject({
        status: 'refused',
        code: 'free_greeting_not_allowed',
      })
      expect(await paymentCount(id)).toBe(0)
    } finally {
      await setPrice(GREETING_MINOR)
    }
  })

  // The venue that gives greetings away instead (D196's free option on D169, D203): the order is
  // taken free, the row carries no money and no payment is opened for it.
  it('takes the greeting free where the venue gives them away, and never on the tap', async () => {
    await setPrice(null)
    await accepted({ type: 'song_settings.set', freeGreetingsOn: true }, person(ownerId))
    try {
      const { id, songId } = await withDj('rada', true)

      const details = await tapAccepted('sasho', songId)
      expect(details).toMatchObject({ free: true, withDj: true })
      expect(await paymentCount(id)).toBe(0)

      const greeting = await orderedGreeting('sasho', id)
      expect(greeting).toMatchObject({ free: true, amountMinor: 0 })
      expect(await requestRow(greeting.id)).toMatchObject({
        kind: 'greeting',
        is_free: true,
        amount_minor: 0,
        greeting_text: WORDS,
        attached_to_id: id,
        status: 'waiting',
      })
      expect(await supportRow(greeting.id, 'sasho')).toMatchObject({
        is_free: true,
        amount_minor: 0,
        payment_id: null,
      })
      expect(await paymentCount(greeting.id)).toBe(0)
    } finally {
      await accepted({ type: 'song_settings.set', freeGreetingsOn: false }, person(ownerId))
      await setPrice(GREETING_MINOR)
    }
  })

  // **The waiting case is untouched** (D196, Martin 12-07, #992): the free door never reaches a
  // song that already has a live paid request while that song is still waiting, which is the test
  // D200 says must still pass. The relaxation above is for the DJ's set alone.
  it('still refuses the free door on a paid song that is waiting', async () => {
    const { songId } = await waiting('tanya', false)

    expect(await tap('vasil', songId, { free: true })).toMatchObject({
      status: 'refused',
      code: 'free_not_allowed',
    })
  })

  // A second tap on a song still waiting is the ask's own refusal, and a greeting on a song of
  // their own is taken whether the DJ has it or not: the attachment asks only that the song be
  // theirs and still unsettled (D203), so there is no race between the offer and the DJ's set.
  it('refuses a second tap on a waiting song, and takes a greeting on it all the same', async () => {
    const { id, songId } = await waiting('yavor', false)

    await tapAccepted('zina', songId)
    expect(await tap('zina', songId)).toMatchObject({
      status: 'refused',
      code: 'already_supporting',
    })

    const greeting = await orderedGreeting('zina', id)
    expect(await requestRow(greeting.id)).toMatchObject({
      kind: 'greeting',
      attached_to_id: id,
      amount_minor: GREETING_MINOR,
      status: 'waiting',
    })
    // Their own join on the song is untouched by it: two orders, two holds.
    expect(await paymentOf(id, 'zina')).toMatchObject({ amount_minor: SONG_MINOR })
    expect(await paymentOf(greeting.id, 'zina')).toMatchObject({ amount_minor: GREETING_MINOR })
  })

  // **The release window** (D203: one clock, no second number): a greeting is money of its own, so
  // it carries the venue's whole window from its own payment, and the song it names keeps the time
  // its own ask gave it. A song asked for free an hour and a half ago is swept on that time, and the
  // greeting ordered on it is not — no guest's money is swept early, because none of it ever stood
  // on the song.
  it('counts the greeting’s window from its own payment and leaves the song’s where the ask put it', async () => {
    const { id, songId } = await withDj('ana', true)
    await askedMinutesAgo(id, 90)
    const stale = await requestRow(id)
    expect(stale.release_by?.getTime()).toBeLessThan(Date.now())

    await tapAccepted('bojan', songId)
    const greeting = await orderedGreeting('bojan', id)
    const payment = await paymentOf(greeting.id, 'bojan')

    // The greeting's own window, from its own payment — counted from the tap and not from the
    // provider's confirmation of the hold (#1024): the payment is still `priced`.
    expect((await requestRow(greeting.id)).release_by).toEqual(
      minutesAfter(payment.created_at, WINDOW_MINUTES),
    )
    expect(payment.state).toBe('priced')
    // And the song's is where it was: the greeting's money is not on it, so it moves nothing.
    expect((await requestRow(id)).release_by).toEqual(stale.release_by)

    await accepted({ type: 'songs.release_expired', serviceDate: night }, worker())
    // The song's time had run out, so it goes; the greeting's has not, so it stays, and the words
    // the DJ has not read are still theirs to read.
    expect(await requestRow(id)).toMatchObject({ status: 'released', reason: 'not_played_in_time' })
    expect(await requestRow(greeting.id)).toMatchObject({ status: 'waiting', settled_at: null })
  })

  // **Only a payment still alive moves the window**: a card form the guest walked away from reads
  // `awaiting_guest` until a job lets it go, and must hold nothing. The second half is the control
  // — a hold that stands does move it — so the first cannot pass by the helper counting nothing.
  // Pinned on a song asked for free that two later guests pay for (D199), so the only money on it
  // is theirs and the ask's own time is what the fallback must reach.
  it('moves the window for a hold that stands and not for a form that has run out', async () => {
    const { id, songId } = await waiting('cveta', true)
    await askedMinutesAgo(id, 90)
    const asked = await requestRow(id)

    // The guest who walked away: their form is open at the provider and its ten minutes are gone.
    await tapAccepted('dani', songId)
    const abandoned = await paymentOf(id, 'dani')
    await world.owner.query(
      `update restro.payments
          set state = 'awaiting_guest', session_ends_at = now() - interval '1 minute',
              confirm_by = now() - interval '1 minute'
        where id = $1`,
      [abandoned.id],
    )
    // A second guest, whose own payment is let go again at once: that release is what makes the
    // window be recounted with the abandoned row as the only one left.
    await tapAccepted('emil', songId)
    const second = await paymentOf(id, 'emil')
    await accepted(
      { type: 'songs.release_hold', paymentId: second.id, reason: 'hold_expired' },
      worker(),
    )

    // Nothing alive stands on the song, so the window is the one the ask carried.
    expect((await requestRow(id)).release_by).toEqual(minutesAfter(asked.asked_at, WINDOW_MINUTES))

    // The control: the abandoned row reaches `held` after all, and the window is its own again.
    await held(id, 'dani')
    expect((await requestRow(id)).release_by).toEqual(
      minutesAfter(abandoned.created_at, WINDOW_MINUTES),
    )
  })

  // **A song the DJ has is never demoted back to free** (D166, D199, D200): it is moved to the paid
  // block while it waits, reaches the DJ, and then loses the money that moved it. The demotion
  // stops at the edge of that set, and the window is all that moves.
  it('never puts a song the DJ has back in the free block when its money goes', async () => {
    const { id, songId } = await waiting('filipa', true)
    await tapAccepted('georgi', songId)
    const payment = await held(id, 'georgi')
    expect(await requestRow(id)).toMatchObject({
      is_free: false,
      amount_minor: SONG_MINOR,
      status: 'waiting',
    })
    // The set is widened, so the song it moved reaches the DJ.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 20 }, person(ownerId))
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj' })

    await accepted(
      { type: 'songs.release_hold', paymentId: payment.id, reason: 'hold_expired' },
      worker(),
    )

    // A waiting song would have gone back to free here (D199); this one holds its kind.
    expect(await requestRow(id)).toMatchObject({
      is_free: false,
      amount_minor: SONG_MINOR,
      status: 'with_dj',
      settled_at: null,
    })
  })

  // ────────────── what a refusal answers about money (#1088) ──────────────
  //
  // The DJ's toast says "the money is released" only where the mark let some go. The answer carries
  // that as `released`, counted from the held payments the command owed a step for: never the row's
  // free flag, which a song asked free keeps for good once the DJ has it.

  // **The case the two tests disagree on**: asked for free, with the DJ, then backed with money.
  // The row stays free (D166: nothing pushes a song out of the DJ's set), yet it holds money, and
  // the DJ's refusal lets it go.
  it('says the money is released when a song asked free and backed with money is not played', async () => {
    const { id, songId } = await waiting('flora', true)
    await tapAccepted('gosho', songId)
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 20 }, person(ownerId))
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj' })
    await held(id, 'gosho')
    // The tap above moved the song to the paid block (`moves`, `ask.ts`), so no command today ends
    // with a free-flagged song that holds money. The row is put in that shape directly, the shape
    // the ticket warns of: the flag says free, the payment says otherwise. This is the pair the
    // toast must not confuse, and the answer must follow the payment.
    await world.owner.query(
      'update restro.song_requests set is_free = true, amount_minor = 0, price_id = null where id = $1',
      [id],
    )
    expect(await requestRow(id)).toMatchObject({ is_free: true, status: 'with_dj' })
    expect(await paymentOf(id, 'gosho')).toMatchObject({ state: 'held' })

    const details = await accepted(
      { type: 'songs.mark_not_played', songRequestId: id, reason: 'not_my_set' },
      person(djId),
    )
    expect(details).toMatchObject({ status: 'not_played', released: 1 })
  })

  it('says nothing was released when a song asked free with no money on it is not played', async () => {
    const { id } = await withDj('hari', true)
    const details = await accepted(
      { type: 'songs.mark_not_played', songRequestId: id, reason: 'not_my_set' },
      person(djId),
    )
    expect(details).toMatchObject({ status: 'not_played', released: 0 })
  })

  it('says the money is released when a greeting with a hold on it is not read', async () => {
    const { id } = await withDj('ivo', false)
    const greeting = await orderedGreeting('ivo', id)
    await held(greeting.id, 'ivo')
    const details = await accepted(
      { type: 'songs.mark_not_played', songRequestId: greeting.id, reason: 'not_for_tonight' },
      person(djId),
    )
    expect(details).toMatchObject({ status: 'not_played', released: 1 })
  })

  it('says nothing was released when a free greeting is not read', async () => {
    await setPrice(null)
    await accepted({ type: 'song_settings.set', freeGreetingsOn: true }, person(ownerId))
    try {
      const { id } = await withDj('jana', true)
      const greeting = await orderedGreeting('jana', id)
      expect(greeting).toMatchObject({ free: true })
      const details = await accepted(
        { type: 'songs.mark_not_played', songRequestId: greeting.id, reason: 'not_my_set' },
        person(djId),
      )
      expect(details).toMatchObject({ status: 'not_played', released: 0 })
    } finally {
      await accepted({ type: 'song_settings.set', freeGreetingsOn: false }, person(ownerId))
      await setPrice(GREETING_MINOR)
    }
  })

  // ────────────── what each guest's own page reads of a greeting (#1065 point 3) ──────────────
  //
  // One song, two guests, and a greeting each: every greeting is a row of its own in their own
  // list (D203), so the whole of this is that neither guest is ever handed the other's.

  it('reads each guest their own greeting order and none of the other’s', async () => {
    const { id, songId } = await withDj('rada', false)
    const askers = await orderedGreeting('rada', id, 'For Rada')
    await tapAccepted('simeon', songId)
    const joiners = await orderedGreeting('simeon', id, 'For Simeon')
    await held(joiners.id, 'simeon')

    // Each reads their own greeting, as its own row naming the song, and not the other's.
    expect(await mineRow(askers.id, 'rada')).toMatchObject({
      kind: 'greeting',
      attachedToId: id,
      amountMinor: GREETING_MINOR,
    })
    expect(await mineRow(joiners.id, 'rada')).toBeUndefined()
    expect(await mineRow(joiners.id, 'simeon')).toMatchObject({
      kind: 'greeting',
      attachedToId: id,
      amountMinor: GREETING_MINOR,
    })
    expect(await mineRow(askers.id, 'simeon')).toBeUndefined()

    // The DJ reads one of them out, and only that guest's own row moves.
    await accepted({ type: 'songs.mark_played', songRequestId: joiners.id }, person(djId))
    expect(await mineRow(joiners.id, 'simeon')).toMatchObject({ status: 'played' })
    expect(await mineRow(askers.id, 'rada')).toMatchObject({ status: 'waiting' })

    // And a guest who ordered no greeting has none of anybody's: their join is all they have.
    await tapAccepted('urban', songId)
    expect(await mineRow(askers.id, 'urban')).toBeUndefined()
    expect(await mineRow(joiners.id, 'urban')).toBeUndefined()
    expect(await mineRow(id, 'urban')).toMatchObject({ kind: 'song', attachedToId: null })
  })
})
