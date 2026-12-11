// Backing a song the DJ already has (#1022, D200), on a real Postgres as the restro_app role.
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
//
// **What D200 decided.** Martin, 12-10, asked whether "no need to pay" covers every song already
// with the DJ or only one asked for free: **"Every song with DJ"**. So a guest who taps to back one
// is charged nothing for the song, however it was asked for; the tap is recorded as a free backing
// (D200's lead call), and a greeting to go with it is what is sold instead, at the venue's price for
// a greeting tied to a song (D169) or free where the venue has set that option (D196).
//
// **The money path this file is mostly about.** Two greetings can now stand on one song — the
// asker's, on the request, and a backer's, on their own `song_supports` row (migration 0082) — and
// each must decide its own hold and no other. D200 names it as the place most likely to go wrong, so
// both directions are pinned, and so is the rule that words nobody has approved are never taken.
//
// **The release window.** A greeting paid for on this path is money arriving on a song whose ask may
// be hours old, and the release sweep reads that time with no regard for whether the DJ has the song
// (`lockExpiredRequests`). So the window is counted from the payment, through the one helper both
// this path and a waiting song's use, and only a payment that is still alive moves it (#1024).
//
// **The DJ's answer to a greeting of a backer's own** is a command of its own (#1028), named by
// that backing's `sb_` id: a `song_supports` row is keyed by the guest's session hash, which is the
// whole of their identity (D165) and may never reach the DJ's screen (rule 3), so until migration
// 0083 gave the row an id there was nothing the DJ could name. Everything below drives that
// command, as their screen does; nothing here writes a greeting state with the owner's connection.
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

/** The song's price and the tied greeting's, both this file's own numbers. */
const SONG_MINOR = 500
const GREETING_MINOR = 300

/** What a guest types; the words themselves never leave the backend (rule 3). */
const WORDS = 'Happy birthday, Mira'

describe.skipIf(!hasDatabase)('backing a song the DJ already has (as the restro_app role)', () => {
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
  const tap = (
    who: string,
    songId: string,
    options: { readonly free?: boolean; readonly greetingText?: string } = {},
  ) =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(options.free === true ? { free: true } : { handleHash: handleOf(who) }),
        ...(options.greetingText === undefined ? {} : { greetingText: options.greetingText }),
      },
      guest(),
    )
  const tapAccepted = async (
    who: string,
    songId: string,
    options: { readonly free?: boolean; readonly greetingText?: string } = {},
  ) => {
    const result = await tap(who, songId, options)
    expect(result.status, `${who} taps: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  /**
   * The words sent from the offer the tap's answer carried (#1065 point 2), through the real
   * command: the request, this guest's session and the words, and **no amount** — what the greeting
   * costs is the command's own read of the venue's price when it runs (D197). The handle is minted
   * every time, as the guest's page mints one for every send, and the command leaves it unused
   * where the venue gives this kind of greeting away.
   */
  const buyGreeting = (
    who: string,
    id: string,
    words: string = WORDS,
    options: { readonly receiptEmail?: string } = {},
  ) =>
    run(
      {
        type: 'song_request.buy_backing_greeting',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songRequestId: id,
        greetingText: words,
        handleHash: handleOf(who),
        ...(options.receiptEmail === undefined ? {} : { receiptEmail: options.receiptEmail }),
      },
      guest(),
    )
  const boughtGreeting = async (
    who: string,
    id: string,
    words: string = WORDS,
    options: { readonly receiptEmail?: string } = {},
  ) => {
    const result = await buyGreeting(who, id, words, options)
    expect(result.status, `${who} buys the words: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select is_free, amount_minor::int as amount_minor, price_id, supporters, status,
                greeting_state, asked_at, release_by, settled_at
           from restro.song_requests where id = $1`,
        [id],
      )
    )[0] as {
      is_free: boolean
      amount_minor: number
      price_id: string | null
      supporters: number
      status: string
      greeting_state: string | null
      asked_at: Date
      release_by: Date | null
      settled_at: Date | null
    }
  const supportRow = async (id: string, who: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, greeting_minor::int as greeting_minor,
                payment_id, greeting_text, greeting_state, greeting_by, greeting_resent,
                receipt_email, withdrawn_at
           from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0] as
      | {
          is_free: boolean
          amount_minor: number
          greeting_minor: number
          payment_id: string | null
          greeting_text: string | null
          greeting_state: string | null
          greeting_by: string | null
          greeting_resent: boolean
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

  /** The backing's own `sb_` id, which is the only handle the DJ's answer has on that row (#1028). */
  const backingId = async (id: string, who: string) =>
    (
      await rows(
        'select id from restro.song_supports where song_request_id = $1 and guest_session_hash = $2',
        [id, sessionOf(who)],
      )
    )[0]?.id as string

  /**
   * The DJ's answer to a greeting of a **backer's own** (#1028), through the real command: the
   * backing's own id, as the DJ's screen has it, and `applyService` with its permission, provenance,
   * locks and Log entry (rule 1). Nothing here writes a greeting state by hand.
   */
  async function answerBackersGreeting(id: string, who: string, state: 'approved' | 'refused') {
    return await accepted(
      {
        type:
          state === 'approved' ? 'songs.approve_backing_greeting' : 'songs.refuse_backing_greeting',
        songBackingId: await backingId(id, who),
      },
      person(djId),
    )
  }

  /** The DJ's set and the queue, emptied: every test below starts from a night with nothing open. */
  async function clearNight() {
    const open = await rows(
      'select id from restro.song_requests where venue_id = $1 and settled_at is null order by id',
      [world.venueId],
    )
    for (const row of open) {
      await accepted(
        { type: 'songs.mark_not_played', songRequestId: row.id as string, reason: 'not_my_set' },
        person(djId),
      )
    }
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
   * the ask is promoted the moment it is made — by the queue filling itself and no test's hand
   * (D164). The status is asserted, so nothing below can pass against a song that is still waiting.
   */
  async function withDj(
    who: string,
    free: boolean,
    greeting?: { readonly text: string; readonly answer: 'approved' | 'refused' },
  ) {
    await clearNight()
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 20 }, person(ownerId))
    const songId = await freshSong()
    const details = await tapAccepted(who, songId, {
      ...(free ? { free: true } : {}),
      ...(greeting === undefined ? {} : { greetingText: greeting.text }),
    })
    const id = details.songRequestId as string
    // A greeting of the asker's keeps the song out of the set until the DJ has seen the words
    // (D167), so it is answered here — either way, since a refusal keeps the song and lets it into
    // the set all the same (D169). This file is about what a *later* guest's tap does.
    if (greeting !== undefined) {
      await accepted(
        {
          type: greeting.answer === 'approved' ? 'songs.approve_greeting' : 'songs.refuse_greeting',
          songRequestId: id,
        },
        person(djId),
      )
    }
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

  /** The venue's prices: the song's, and the tied greeting's or none at all (D169). */
  const setPrice = (tiedGreetingMinor: number | null) =>
    accepted(
      {
        type: 'song_prices.set',
        requestMinor: SONG_MINOR,
        tiedGreetingMinor,
        freeGreetingMinor: 400,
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
    // Tied greetings on, so there is something to sell in the song's place (D169); the second door
    // open, so a free ask exists at a priced venue at all (D196); the cap wide, so no test meets it
    // by accident.
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        tiedGreetingsOn: true,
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
      greeting_minor: 0,
      payment_id: null,
      greeting_text: null,
      greeting_state: null,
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
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf('boris'),
    })
    expect(read?.mine.find((row) => row.id === id)).toMatchObject({
      status: 'with_dj',
      ownFree: true,
    })
  })

  // **The half Martin's answer widened** ("Every song with DJ"): the same song paid for by the
  // guest who asked for it, backed by a second guest, who is still charged nothing.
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
    // backer adds nothing to the total paid (D193), so nothing about the paid order moves.
    expect(await paymentCount(id)).toBe(1)
    expect(await requestRow(id)).toMatchObject({
      is_free: false,
      amount_minor: SONG_MINOR,
      status: 'with_dj',
      supporters: 2,
    })
  })

  // **Payments already on the song are untouched** (D200 on D166): the hold taken while it waited
  // still captures when the DJ marks it played (D163), with a free backer on it.
  it('captures a hold already on a song the DJ has when it is played, free backer and all', async () => {
    const { id, songId } = await withDj('elena', false)
    const payment = await held(id, 'elena')
    await tapAccepted('filip', songId)

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    // The sixty seconds to undo the mark, pushed into the past: nothing of a guest's money moves
    // while they run (D164).
    await world.owner.query(
      "update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1",
      [id],
    )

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
   * **A tap never charges for words** (D200: "Nothing is held and no card step opens. The tap is a
   * refusal carrying an offer, so a guest with a saved card is not charged on one tap"; #1065
   * point 1).
   *
   * The scene: this venue prices songs and prices a greeting tied to one, the song is in the DJ's
   * set, and a guest with a saved card types a greeting and asks. The form they typed into quoted
   * the song's price and the greeting's; nothing on it said the song was free. So the one thing the
   * tap may not do is take an amount that was never quoted — which is what the greeting's price
   * alone is. The backing is recorded, the words are left unsold, and the answer says the DJ has
   * the song so the screen can offer them again with their price in front of the guest.
   */
  it('takes nothing on a tap that carries words, and leaves the words unsold', async () => {
    const { id, songId } = await withDj('wanda', true)

    const details = await tapAccepted('xenia', songId, { greetingText: WORDS })
    // `free` is what decides whether the door above hands this guest a payment handle, which is
    // what opens a card step: on this path there is none to hand out.
    expect(details).toMatchObject({ supported: true, free: true, withDj: true })

    expect(await supportRow(id, 'xenia')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      greeting_minor: 0,
      // Unsold: not stored either, so nothing of them reaches the DJ until the guest sends them
      // from the offer at a price they have seen.
      greeting_text: null,
      greeting_state: null,
      payment_id: null,
    })
    // Nothing is held: no payment row exists on this song at all, the asker's ask being free too.
    expect(await paymentCount(id)).toBe(0)
    // The song itself is untouched, as every tap on the DJ's set leaves it (D164, D200).
    expect(await requestRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'with_dj',
      greeting_state: null,
    })
  })

  // **The greeting sold in the song's place** (D199, D200): the venue's tied price, on this guest's
  // own row, which is not marked free — they pay nothing for the song and the greeting's price for
  // the greeting, and their screen reads their own row to know they have a hold (D199). The tap
  // above held nothing; this send is what holds, and the two halves are one scene read in order.
  it("holds the tied greeting's price on a backer's own row, which is not free", async () => {
    const { id, songId } = await withDj('gabi', true)
    await tapAccepted('hris', songId)

    const details = await boughtGreeting('hris', id)
    expect(details).toMatchObject({ free: false, greetingState: 'waiting' })

    expect(await supportRow(id, 'hris')).toMatchObject({
      is_free: false,
      amount_minor: GREETING_MINOR,
      greeting_minor: GREETING_MINOR,
      greeting_text: WORDS,
      // Nothing of a greeting reaches the room before the DJ has seen the words (D167).
      greeting_state: 'waiting',
      greeting_by: null,
      greeting_resent: false,
    })
    expect(await paymentOf(id, 'hris')).toMatchObject({
      amount_minor: GREETING_MINOR,
      currency: 'EUR',
      state: 'priced',
    })
    // The song is not touched by it: the money is a greeting's, so the request stays the free one
    // it was asked as and is not moved to the paid block (D200).
    expect(await requestRow(id)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'with_dj',
      // The asker's own greeting state, which this guest's words never became.
      greeting_state: null,
    })
  })

  // **The send the offer's button makes, on the state the ask refuses** (#1062's first merge gate).
  // The guest's backing is already written by the tap that offered this, so the ask has nothing to
  // give them: it refuses the second tap as `already_supporting`, which is why the offer's button
  // cannot be the ask's. Both halves are driven on one session here, so the contrast is read from
  // the live commands rather than from a comment about them — move the offer's button back to the
  // ask and this test says what the guest would see.
  it("refuses the ask a backer's second tap, and takes the same words through the offer's own send", async () => {
    const { id, songId } = await withDj('mitko', true)
    await tapAccepted('nadia', songId)

    expect(await tap('nadia', songId, { greetingText: WORDS })).toMatchObject({
      status: 'refused',
      code: 'already_supporting',
    })

    const details = await boughtGreeting('nadia', id)
    expect(details).toMatchObject({ free: false, greetingState: 'waiting' })
    expect(await supportRow(id, 'nadia')).toMatchObject({
      greeting_text: WORDS,
      greeting_state: 'waiting',
      greeting_minor: GREETING_MINOR,
    })
  })

  // **The address, and the one expression that decides it** (D189 points 1, 2 and 8a; #1062's
  // second merge gate): a paid greeting keeps what the guest left for the provider's confirmation,
  // and a greeting the venue gives away keeps nothing — asserted on the row the worker reads, with
  // the address sent anyway, because the rule is the command's and not the screen's.
  it("keeps a paid greeting's address for the provider, and none where the kind is given away", async () => {
    const { id, songId } = await withDj('ognyan', true)
    await tapAccepted('plamen', songId)
    await boughtGreeting('plamen', id, WORDS, { receiptEmail: 'plamen@example.test' })
    expect(await supportRow(id, 'plamen')).toMatchObject({
      is_free: false,
      greeting_minor: GREETING_MINOR,
      receipt_email: 'plamen@example.test',
    })
    // The asker's own row is not a party to this guest's payment, so it keeps no address of theirs.
    expect(await supportRow(id, 'ognyan')).toMatchObject({ receipt_email: null })

    await setPrice(null)
    await accepted({ type: 'song_settings.set', freeTiedGreetingsOn: true }, person(ownerId))
    try {
      const given = await withDj('radost', true)
      await tapAccepted('stefan', given.songId)
      expect(
        await boughtGreeting('stefan', given.id, WORDS, { receiptEmail: 'stefan@example.test' }),
      ).toMatchObject({ free: true })
      // No provider payment, so nothing to confirm and nothing kept — whatever the page sent and
      // whatever field it drew.
      expect(await supportRow(given.id, 'stefan')).toMatchObject({
        greeting_text: WORDS,
        payment_id: null,
        receipt_email: null,
      })
      expect(await paymentCount(given.id)).toBe(0)
    } finally {
      await accepted({ type: 'song_settings.set', freeTiedGreetingsOn: false }, person(ownerId))
      await setPrice(GREETING_MINOR)
    }
  })

  // **One backing, one greeting.** The same send again is a phone whose answer was lost, and finds
  // its own words waiting rather than buying them twice; any other words are refused, there being
  // no second greeting on a backing to buy and no revision loop (D169).
  it('sells the words once: the same send again is taken, a second greeting refused', async () => {
    const { id, songId } = await withDj('iva', true)
    await tapAccepted('kalin', songId)
    await boughtGreeting('kalin', id)

    const again = await boughtGreeting('kalin', id)
    expect(again).toMatchObject({ repeated: true, greetingState: 'waiting' })
    expect(await paymentCount(id)).toBe(1)

    expect(await buyGreeting('kalin', id, 'And one more thing')).toMatchObject({
      status: 'refused',
      code: 'greeting_unanswered',
    })
    expect(await supportRow(id, 'kalin')).toMatchObject({
      greeting_text: WORDS,
      amount_minor: GREETING_MINOR,
    })
    expect(await paymentCount(id)).toBe(1)

    // And once the DJ has answered them, they are answered: the second refusal is final (D169).
    await answerBackersGreeting(id, 'kalin', 'refused')
    expect(await buyGreeting('kalin', id, 'Try again')).toMatchObject({
      status: 'refused',
      code: 'greeting_answered',
    })
    expect(await paymentCount(id)).toBe(1)
  })

  // **The price is the venue's when the words are sent, not the one the offer quoted** (D197, as a
  // join is: "what it costs is what asking costs tonight"). The page sends no amount and the
  // command reads the price itself, so a venue that re-prices while the guest types charges the
  // price it has now. Nothing here passes a figure in, which is what makes this a test of where the
  // amount came from.
  it('charges the venue’s tied-greeting price as it stands when the words are sent', async () => {
    const { id, songId } = await withDj('mila', true)
    await tapAccepted('niki', songId)
    await setPrice(GREETING_MINOR * 2)
    try {
      await boughtGreeting('niki', id)
      expect(await supportRow(id, 'niki')).toMatchObject({
        amount_minor: GREETING_MINOR * 2,
        greeting_minor: GREETING_MINOR * 2,
      })
      expect(await paymentOf(id, 'niki')).toMatchObject({ amount_minor: GREETING_MINOR * 2 })
    } finally {
      await setPrice(GREETING_MINOR)
    }
  })

  // A guest with no backing of their own has nothing to buy words on: the offer is made on the tap
  // that recorded one, and another guest's backing is none of theirs (D165).
  it('refuses words from a guest who has not backed the song', async () => {
    const { id, songId } = await withDj('olia', true)
    await tapAccepted('pena', songId)

    expect(await buyGreeting('rumen', id)).toMatchObject({
      status: 'refused',
      code: 'not_supporting',
    })
    expect(await supportRow(id, 'rumen')).toBeUndefined()
    expect(await paymentCount(id)).toBe(0)
  })

  // **The money path D200 names as the one most likely to go wrong**, first direction: the asker's
  // greeting refused takes the asker's own words out of their hold and leaves the backer's alone.
  it("does not reduce a backer's greeting hold when the asker's greeting is refused", async () => {
    const { id, songId } = await withDj('irina', false, { text: WORDS, answer: 'refused' })
    const askersPayment = await held(id, 'irina')
    await tapAccepted('jana', songId)
    await boughtGreeting('jana', id)
    const backersPayment = await held(id, 'jana')
    await answerBackersGreeting(id, 'jana', 'approved')
    expect(await requestRow(id)).toMatchObject({ greeting_state: 'refused' })

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    await world.owner.query(
      "update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1",
      [id],
    )

    // The asker: the song's price alone, their greeting's share left behind (D169).
    await accepted(
      { type: 'songs.capture_hold', paymentId: askersPayment.id, capturedMinor: SONG_MINOR },
      worker(),
    )
    // The backer: the whole of their hold, which is their greeting's price. The refusal above was
    // not theirs, and a capture above what is due is refused rather than written down.
    await accepted(
      {
        type: 'songs.capture_hold',
        paymentId: backersPayment.id,
        capturedMinor: GREETING_MINOR,
      },
      worker(),
    )
    expect(await paymentOf(id, 'jana')).toMatchObject({
      state: 'captured',
      amount_minor: GREETING_MINOR,
    })
  })

  // The other direction: a backer's greeting refused leaves the asker's hold whole, and the
  // backer's own goes back entire — the greeting's money is all of it (D169, D200).
  it("leaves the asker's hold whole when a backer's greeting is refused, and releases the backer's", async () => {
    const { id, songId } = await withDj('kiril', false, { text: WORDS, answer: 'approved' })
    const askersPayment = await held(id, 'kiril')
    await tapAccepted('lora', songId)
    await boughtGreeting('lora', id)
    const backersPayment = await held(id, 'lora')
    await answerBackersGreeting(id, 'lora', 'refused')

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    await world.owner.query(
      "update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1",
      [id],
    )

    // The asker's greeting was approved, so their whole hold is taken: the song's price and their
    // greeting's, untouched by the refusal of somebody else's words.
    await accepted(
      {
        type: 'songs.capture_hold',
        paymentId: askersPayment.id,
        capturedMinor: SONG_MINOR + GREETING_MINOR,
      },
      worker(),
    )
    // And nothing of the backer's can be taken at all: their refused greeting was the whole hold.
    expect(
      await run(
        {
          type: 'songs.capture_hold',
          paymentId: backersPayment.id,
          capturedMinor: GREETING_MINOR,
        },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
    await accepted(
      { type: 'songs.release_hold', paymentId: backersPayment.id, reason: 'greeting_refused' },
      worker(),
    )
    expect(await paymentOf(id, 'lora')).toMatchObject({
      state: 'released',
      amount_minor: GREETING_MINOR,
    })
  })

  // --- The DJ's answer to a greeting of a backer's own (#1028) --------------------------------
  // The command itself: what it writes, what it leaves alone, and what it refuses. Until it existed
  // nothing could write that row's state, so D200's offer sold nothing — the hold was always
  // released and the words never reached the room.

  // What the DJ's screen is given: the backing's own id and public fields, and no trace of the
  // guest's session — the hash is the whole of their identity (D165) and never leaves the backend
  // (rule 3).
  it("gives the DJ's screen the backing's own id and public fields, and never the session", async () => {
    const { id, songId } = await withDj('pavel', true)
    await tapAccepted('rosen', songId)
    await boughtGreeting('rosen', id)
    const backing = await backingId(id, 'rosen')

    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-read' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    // Its own item of the greetings to check, named by the backing and standing on a song the DJ
    // has.
    const theirs = read.queue.toAnswer.filter((row) => row.backingId !== null)
    expect(theirs).toHaveLength(1)
    expect(theirs[0]).toMatchObject({
      id: backing,
      backingId: backing,
      withDj: true,
      greetingText: WORDS,
    })
    // The song itself is in the DJ's set and stays there, and nothing of the guest's session is
    // read.
    expect(read.queue.set.map((row) => row.id)).toEqual([id])
    expect(JSON.stringify(read.queue)).not.toContain(sessionOf('rosen'))

    // Once approved it leaves the list to check and is listed on the song's own card instead.
    await answerBackersGreeting(id, 'rosen', 'approved')
    const after = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-read' },
    })
    if (!after.ok) throw new Error(`refused: ${after.code}`)
    expect(after.queue.toAnswer.filter((row) => row.backingId !== null)).toEqual([])
    expect(after.queue.set[0]?.backingGreetings).toEqual([WORDS])
  })

  it("writes only that backing's own answer, and leaves the song and the asker alone", async () => {
    const { id, songId } = await withDj('teodora', false, { text: WORDS, answer: 'approved' })
    await tapAccepted('simeon', songId)
    await boughtGreeting('simeon', id)
    expect(await awaiting()).toBe(1)

    const details = await answerBackersGreeting(id, 'simeon', 'approved')
    expect(details).toMatchObject({
      songBackingId: await backingId(id, 'simeon'),
      greetingState: 'approved',
    })
    // Their own row carries the answer and the actor who gave it.
    expect(await supportRow(id, 'simeon')).toMatchObject({
      greeting_state: 'approved',
      greeting_by: `user:${djId}`,
    })
    // The asker's own greeting is untouched, and so is the song: a backer's words gate nothing.
    expect(await requestRow(id)).toMatchObject({ greeting_state: 'approved', status: 'with_dj' })
    expect(await supportRow(id, 'teodora')).toMatchObject({ greeting_state: null })
    expect(await awaiting()).toBe(1)
  })

  // **A refusal keeps the song in the DJ's set** (D200): it is not the song's greeting, so there is
  // nothing for the refusal to pull out of their set — only this guest's own words are refused.
  it("keeps the song in the DJ's set when a backer's greeting is refused", async () => {
    const { id, songId } = await withDj('todor', true)
    await tapAccepted('veselin', songId)
    await boughtGreeting('veselin', id)
    await held(id, 'veselin')

    await answerBackersGreeting(id, 'veselin', 'refused')
    expect(await supportRow(id, 'veselin')).toMatchObject({ greeting_state: 'refused' })
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj', settled_at: null })
    expect(await awaiting()).toBe(1)
  })

  // The Log line names the backing and the request, and never the guest or the words (rule 3, D111,
  // D189 point 8): a kind of its own, because these words are not the request's.
  it("logs the answer under its own kind, with the backing's id and nothing of the guest", async () => {
    const { id, songId } = await withDj('zdravka', true)
    await tapAccepted('yordan', songId)
    await boughtGreeting('yordan', id)
    const backing = await backingId(id, 'yordan')
    await answerBackersGreeting(id, 'yordan', 'approved')

    const log = await rows(
      `select kind, song_request_id, from_state, to_state, details, actor
         from restro.log_entries
        where venue_id = $1 and kind = 'song_support.greeting'
        order by seq desc limit 1`,
      [world.venueId],
    )
    expect(log[0]).toMatchObject({
      kind: 'song_support.greeting',
      song_request_id: id,
      from_state: 'waiting',
      to_state: 'approved',
      details: { backingId: backing },
      actor: `user:${djId}`,
    })
    expect(JSON.stringify(log[0])).not.toContain(WORDS)
    expect(JSON.stringify(log[0])).not.toContain(sessionOf('yordan'))
  })

  it('answers each greeting once: the same answer again is taken, the opposite one refused', async () => {
    const { id, songId } = await withDj('ani', true)
    await tapAccepted('bogdan', songId)
    await boughtGreeting('bogdan', id)
    const backing = await backingId(id, 'bogdan')
    await answerBackersGreeting(id, 'bogdan', 'refused')

    // The same tap again finds it done and says so, as the request's own answer does.
    expect(
      await run({ type: 'songs.refuse_backing_greeting', songBackingId: backing }, person(djId)),
    ).toMatchObject({ status: 'accepted' })
    // The other way is refused: a greeting is answered once and there is no revision loop (D169).
    expect(
      await run({ type: 'songs.approve_backing_greeting', songBackingId: backing }, person(djId)),
    ).toMatchObject({ status: 'refused', code: 'greeting_answered' })
    expect(await supportRow(id, 'bogdan')).toMatchObject({ greeting_state: 'refused' })
  })

  it('refuses a backing this venue has not got, and one that carries no words of its own', async () => {
    const { id, songId } = await withDj('cveta', true)
    // A backing with no greeting: the ordinary free tap, which buys no words.
    await tapAccepted('dimitar', songId)
    expect(
      await run(
        { type: 'songs.refuse_backing_greeting', songBackingId: await backingId(id, 'dimitar') },
        person(djId),
      ),
      // Its own code, never the request's `no_greeting`: the two greeting states are never read for
      // each other (D200), and that holds for a refusal as much as for a capture.
    ).toMatchObject({ status: 'refused', code: 'backing_no_greeting' })
    expect(
      await run(
        { type: 'songs.approve_backing_greeting', songBackingId: newId('sb') },
        person(djId),
      ),
    ).toMatchObject({ status: 'refused', code: 'backing_missing' })
  })

  // **Words nobody has approved are never sold** (D199's lead call on D163): a backer's greeting
  // still waiting when the song is played takes nothing, because the DJ may play a song he already
  // has before anybody has read the words that arrived after it.
  it("takes nothing of a backer's greeting the DJ has not answered when the song plays", async () => {
    const { id, songId } = await withDj('mira', true)
    await tapAccepted('nikola', songId)
    await boughtGreeting('nikola', id)
    const payment = await held(id, 'nikola')
    expect(await supportRow(id, 'nikola')).toMatchObject({ greeting_state: 'waiting' })

    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    await world.owner.query(
      "update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1",
      [id],
    )

    expect(
      await run(
        { type: 'songs.capture_hold', paymentId: payment.id, capturedMinor: GREETING_MINOR },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
  })

  // **Where the venue has set no price for a tied greeting there is nothing to offer** (D200): the
  // song is still backed for nothing. A tap that carries words is taken like any other and sells
  // none of them (#1065 point 1), so what the venue's prices say is now read where the words are
  // sold and not here — the tap stores none of them whatever the venue charges.
  it('offers no greeting where the venue has set no price for one, and still records the backing', async () => {
    await setPrice(null)
    try {
      const { id, songId } = await withDj('olga', true)

      const details = await tapAccepted('petar', songId, { greetingText: WORDS })
      expect(details).toMatchObject({ free: true, withDj: true })
      expect(await supportRow(id, 'petar')).toMatchObject({
        is_free: true,
        greeting_text: null,
        greeting_state: null,
        payment_id: null,
      })
      expect(await paymentCount(id)).toBe(0)
      // And the send has nothing to sell either: no price, and this venue has not given the kind
      // away, so the words are refused as a free greeting the venue does not take is.
      expect(await buyGreeting('petar', id)).toMatchObject({
        status: 'refused',
        code: 'free_greeting_not_allowed',
      })
      expect(await supportRow(id, 'petar')).toMatchObject({ greeting_text: null })
      expect(await paymentCount(id)).toBe(0)
    } finally {
      await setPrice(GREETING_MINOR)
    }
  })

  // The venue that gives tied greetings away instead (D196's free option on D169): the tap sells
  // nothing there either, and the words wait for the offer's own send as they do at any other
  // venue (#1065 point 1) — one rule for the tap, so no screen has to tell the two apart. The send
  // then takes them free: the row stays free and no payment is opened for them.
  it('takes the words free where the venue gives that kind away, and never on the tap', async () => {
    await setPrice(null)
    await accepted({ type: 'song_settings.set', freeTiedGreetingsOn: true }, person(ownerId))
    try {
      const { id, songId } = await withDj('rada', true)

      const details = await tapAccepted('sasho', songId, { greetingText: WORDS })
      expect(details).toMatchObject({ free: true, withDj: true })
      expect(await supportRow(id, 'sasho')).toMatchObject({
        is_free: true,
        amount_minor: 0,
        greeting_minor: 0,
        greeting_text: null,
        greeting_state: null,
        payment_id: null,
      })
      expect(await paymentCount(id)).toBe(0)

      expect(await boughtGreeting('sasho', id)).toMatchObject({
        free: true,
        greetingState: 'waiting',
      })
      expect(await supportRow(id, 'sasho')).toMatchObject({
        is_free: true,
        amount_minor: 0,
        greeting_minor: 0,
        greeting_text: WORDS,
        greeting_state: 'waiting',
        payment_id: null,
      })
      expect(await paymentCount(id)).toBe(0)
    } finally {
      await accepted({ type: 'song_settings.set', freeTiedGreetingsOn: false }, person(ownerId))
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

  // And a guest may not put words on somebody else's song while it waits: the asker's greeting is
  // the song's one greeting until the DJ has it (D169).
  it('still refuses words on a song that is waiting', async () => {
    const { id, songId } = await waiting('yavor', false)

    expect(await tap('zina', songId, { greetingText: WORDS })).toMatchObject({
      status: 'refused',
      code: 'already_supporting',
    })
    // And the send is refused there too: a backer of a song still in the queue has no words of
    // their own to buy, whether they carried them in on the tap or sent them after it. The song
    // leaving the DJ's set while a guest had the offer open is the race this covers — the DJ's
    // undo, or a not-played mark.
    //
    // **Pinned on the code, not only the refusal**, so nobody reasons their way back to the ask
    // path's `already_supporting` here: that one is worded "You already asked for this song.
    // Choose another one", which is false twice over for a guest who backed a song the DJ had and
    // was buying words for it. This race has its own code and its own sentence.
    await tapAccepted('zina', songId)
    const payments = await paymentCount(id)
    expect(await buyGreeting('zina', id)).toMatchObject({
      status: 'refused',
      code: 'song_left_dj',
    })
    expect(await supportRow(id, 'zina')).toMatchObject({ greeting_text: null, greeting_minor: 0 })
    // **"Nothing was taken for it" is the words' third sentence**, so it is asserted and not
    // trusted: the refused send opens no payment of its own, and the one this guest already has is
    // their own join at the song's price, untouched. Move a payment write above that guard and
    // this fails.
    expect(await paymentCount(id)).toBe(payments)
    expect(await paymentOf(id, 'zina')).toMatchObject({ amount_minor: SONG_MINOR })
  })

  // **The release window** (D200's branching-manager call, #1024): a greeting paid for on a song
  // asked for an hour and a half ago gets the venue's whole window from that payment, and the sweep
  // — which reads the time with no regard for the DJ having the song — leaves the song alone.
  it("counts the window from the greeting's payment on a song asked for long ago", async () => {
    const { id, songId } = await withDj('ana', true)
    await askedMinutesAgo(id, 90)
    // The ask-based time has passed, so the song would be swept on it: the assertion below means
    // something only because of this.
    const stale = await requestRow(id)
    expect(stale.release_by?.getTime()).toBeLessThan(Date.now())

    await tapAccepted('bojan', songId)
    await boughtGreeting('bojan', id)
    const payment = await paymentOf(id, 'bojan')

    const paid = await requestRow(id)
    expect(paid.release_by).toEqual(minutesAfter(payment.created_at, WINDOW_MINUTES))
    // Counted from the tap and not from the provider's confirmation of the hold (#1024): the
    // payment is still `priced`, and the window is already this guest's.
    expect(payment.state).toBe('priced')

    await accepted({ type: 'songs.release_expired', serviceDate: night }, worker())
    expect(await requestRow(id)).toMatchObject({ status: 'with_dj', settled_at: null })
  })

  // **Only a payment still alive moves the window**: a card form the guest walked away from reads
  // `awaiting_guest` until a job lets it go, and must hold nothing. The second half is the control
  // — a hold that stands does move it — so the first cannot pass by the helper counting nothing.
  it('moves the window for a hold that stands and not for a form that has run out', async () => {
    const { id, songId } = await withDj('cveta', true)
    await askedMinutesAgo(id, 90)
    const asked = await requestRow(id)

    // The guest who walked away: their form is open at the provider and its ten minutes are gone.
    await tapAccepted('dani', songId)
    await boughtGreeting('dani', id)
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
    await boughtGreeting('emil', id)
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

  // ─────────────── what each guest's own page reads of a greeting (#1065 point 3) ───────────────
  //
  // One request, two guests, and at most one greeting each. The read has two places to look — the
  // request carries the asker's words and the backing row carries a backer's own (D200) — and the
  // whole of this is that it never hands one guest the other's.

  it('reads a backer their own greeting, and the asker theirs, on one request', async () => {
    const { id, songId } = await withDj('rada', false, { text: 'For Rada', answer: 'approved' })
    await tapAccepted('simeon', songId)
    await boughtGreeting('simeon', id, 'For Simeon')

    // Each reads the state of the words they sent, and neither reads the other's.
    expect(await mineRow(id, 'simeon')).toMatchObject({
      greeting: 'waiting',
      greetingResent: false,
    })
    expect(await mineRow(id, 'rada')).toMatchObject({ greeting: 'approved' })

    // The DJ answers the backer's words alone, by the backing's own id, and only their row moves.
    await answerBackersGreeting(id, 'simeon', 'refused')
    expect(await mineRow(id, 'simeon')).toMatchObject({
      greeting: 'refused',
      greetingResent: false,
    })
    expect(await mineRow(id, 'rada')).toMatchObject({ greeting: 'approved' })
  })

  it('reads a backer who bought no greeting none of the asker’s', async () => {
    const { id, songId } = await withDj('teodora', false, {
      text: 'For Teodora',
      answer: 'approved',
    })
    await tapAccepted('urban', songId)

    // Their backing row carries no words at all, so there is nothing of theirs to stand.
    expect(await supportRow(id, 'urban')).toMatchObject({
      greeting_text: null,
      greeting_state: null,
    })
    expect(await mineRow(id, 'urban')).toMatchObject({ greeting: null, greetingResent: false })
    expect(await mineRow(id, 'teodora')).toMatchObject({ greeting: 'approved' })
  })

  it('reads nothing of the asker’s greeting to a guest who joined a song still waiting', async () => {
    // The pre-existing half of this: a paid join on a waiting song read the request's greeting, so a
    // guest who had typed nothing was told their greeting was waiting for the DJ.
    await clearNight()
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 20 }, person(ownerId))
    const songId = await freshSong()
    const details = await tapAccepted('vera', songId, { greetingText: 'For Vera' })
    const id = details.songRequestId as string
    // Unanswered words keep the song out of the DJ's set (D167), so it is still waiting here.
    expect(await requestRow(id)).toMatchObject({ status: 'waiting', greeting_state: 'waiting' })

    await tapAccepted('yordan', songId)
    expect(await supportRow(id, 'yordan')).toMatchObject({
      greeting_text: null,
      greeting_state: null,
    })
    expect(await mineRow(id, 'yordan')).toMatchObject({ greeting: null })
    expect(await mineRow(id, 'vera')).toMatchObject({ greeting: 'waiting' })
  })
})
