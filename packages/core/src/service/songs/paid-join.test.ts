// Paying for a song somebody asked for free (#1022, D199), on a real Postgres as the restro_app
// role. Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder
// is.
//
// **What D199 decided.** A venue with a price and the second door open (D196) has paid and free
// requests side by side. One guest asks for a song free; another taps the paid choice on the same
// song. Martin's answer: "we let them pay, and then the song moves to the paid queue". So the join
// is charged tonight's price (D197), the request stops being a free one, and the guest who asked
// first is never charged — their own row stays free and all they gain is a place number.
//
// **Why this file exists.** The paid choice was silently taken as a free one: `addSupport` read the
// kind off the row it was joining, and the guard above it refused only the other direction, so a
// guest who asked for money to be taken had none taken and was joined free (#1013). Nothing failed,
// because no test ever sent the paid door at a song that already had a live free request. Every
// test below sends one.
//
// It also pins the three answers that came with the decision:
//
// - the paid block's tie goes to the song whose **first standing payment** came in earliest, built
//   as the one case where that order and the order of the asks disagree;
// - a moved song that ends up holding nothing **goes back to the free block** and loses its place
//   again, while a song asked for *as* paid never does;
// - a waiting song's release time is the later of its ask and its newest standing payment, plus the
//   venue's window, so a guest's money gets the whole window from their own tap.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { readSongQueueFile } from './queue-file'
import { readSongQueue } from './read'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

/** The venue's release window here: not the default, so no assertion can pass by reading 90. */
const WINDOW_MINUTES = 120

describe.skipIf(!hasDatabase)('paying for a song asked for free (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let djId: string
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

  /** The first ask: the free door (`free`), or the paid one with the page's own handle hash. */
  async function ask(who: string, songId: string, free: boolean): Promise<string> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(free ? { free: true } : { handleHash: handleOf(who) }),
      },
      guest(),
    )
    return details.songRequestId as string
  }

  /**
   * **The tap this ticket is about**: a second guest picks a song that already has a live request
   * and chooses a door. It goes through `song_request.ask`, because that is the only path a door is
   * offered on — the queue's own "ask for it too" (`song_request.support`) shows no choice.
   */
  const tap = (who: string, songId: string, free: boolean) =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(free ? { free: true } : { handleHash: handleOf(who) }),
      },
      guest(),
    )
  const tapAccepted = async (who: string, songId: string, free: boolean) => {
    const result = await tap(who, songId, free)
    expect(result.status, `${who} taps: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select is_free, amount_minor::int as amount_minor, price_id, supporters, status,
                asked_at, release_by
           from restro.song_requests where id = $1`,
        [id],
      )
    )[0] as {
      is_free: boolean
      amount_minor: number
      price_id: string | null
      supporters: number
      status: string
      asked_at: Date
      release_by: Date | null
    }
  const supportRow = async (id: string, who: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, payment_id, withdrawn_at
           from restro.song_supports where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf(who)],
      )
    )[0]
  /** The payment row opened for one guest's ask, reached through their own `song_supports` row. */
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
  async function held(who: string, songRequestId: string) {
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
          // No card key: the same-card rule compares nothing, so these tests are about the kind
          // and the order alone (#747).
          cardKey: null,
        },
      },
      worker(),
    )
    return payment
  }

  /** The requests behind the DJ's set, in the order the queue is read in. */
  const waitingIds = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-paid-join' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue.queue.map((request) => request.id)
  }

  /** Where one request stands in the published file: a number, or null for none (D165). */
  const publishedPlace = async (id: string) => {
    const file = await readSongQueueFile(world.app, world.tenantId, world.venueId, new Date())
    const entry = file?.waiting.find((row) => row.id === id)
    if (entry === undefined) throw new Error(`${id} is not in the published queue`)
    return entry.place
  }

  /** The place this guest's own screen reads on one of their requests. */
  const ownPlace = async (who: string, id: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    const mine = read?.mine.find((row) => row.id === id)
    if (mine === undefined) throw new Error(`${id} is not ${who}'s`)
    return { place: mine.place, isFree: mine.isFree, ownFree: mine.ownFree }
  }

  /** The venue pricing its requests: every test below starts from the price it needs. */
  const setPrice = (requestMinor: number) =>
    accepted({ type: 'song_prices.set', requestMinor, greetingMinor: 300 }, person(ownerId))

  const minutesAfter = (at: Date, minutes: number) => new Date(at.getTime() + minutes * 60_000)

  beforeAll(async () => {
    world = await openServiceWorld('songs-paid-join')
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
    await setPrice(500)
    // The second door open throughout: without it there is no free row at a priced venue for
    // anybody to pay for (D196, #992). The cap is wide, so no test below meets it by accident.
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        freeRequestsPerGuest: 20,
        releaseMinutes: WINDOW_MINUTES,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // One request parks in the awaiting set, so every request these tests make stays `waiting` —
    // the state a guest may add their ask to, and the state the queue's order is read over.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    await held('parker', await ask('parker', await freshSong(), false))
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

  // **The case the ticket exists for.** The paid door on a song with a live free request takes the
  // money and moves the song; the guest who asked for it free keeps a free row and no payment.
  it('charges the paid door on a free song, and moves it to the paid block once the card holds (D199, D207)', async () => {
    const song = await freshSong()
    const request = await ask('anna', song, true)
    expect(await requestRow(request)).toMatchObject({ is_free: true, amount_minor: 0 })

    const details = await tapAccepted('boris', song, false)
    expect(details).toMatchObject({ songRequestId: request, supported: true, free: false })

    // The joiner pays tonight's price, on their own row and their own payment (D197).
    expect(await supportRow(request, 'boris')).toMatchObject({
      is_free: false,
      amount_minor: 500,
    })
    expect(await paymentOf(request, 'boris')).toMatchObject({
      amount_minor: 500,
      currency: 'EUR',
      state: 'priced',
    })
    // The song is still the free request it was: a card form nobody has finished moves nothing.
    expect(await requestRow(request)).toMatchObject({ is_free: true, supporters: 2 })
    await held('boris', request)
    // And the request is a paid one now, naming the price row it was charged from — which the
    // table's own check requires of every paid request (`song_requests_amount`).
    const moved = await requestRow(request)
    expect(moved).toMatchObject({ is_free: false, amount_minor: 500, supporters: 2 })
    expect(moved.price_id).not.toBeNull()

    // **The guest who asked first is not charged and not asked to pay.** Their row is the one they
    // made: free, with no payment at all, and theirs is the only other row on the request.
    expect(await supportRow(request, 'anna')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    expect(await paymentCount(request)).toBe(1)
    // Their screen reads the one change there is: the song is a paid request, so it has a place,
    // and their own ask is still free, so nothing of theirs is about money (`ownFree`).
    const own = await ownPlace('anna', request)
    expect(own).toMatchObject({ isFree: false, ownFree: true })
    expect(own.place).not.toBeNull()
  })

  // The money a moved song holds is the paying guest's alone: the first asker's free row adds
  // nothing to it, so the song sorts between a paid song holding more and one holding less.
  it('sorts a moved song at the money one guest put on it, the free row adding nothing', async () => {
    const rich = await freshSong()
    const poor = await freshSong()
    const song = await freshSong()
    await setPrice(1000)
    const richer = await ask('clara', rich, false)
    await setPrice(200)
    const poorer = await ask('dimo', poor, false)
    await setPrice(500)
    const request = await ask('elena', song, true)
    await tapAccepted('filip', song, false)

    // Standing money is a hold the provider confirms, so each of the three is taken that far.
    await held('clara', richer)
    await held('dimo', poorer)
    await held('filip', request)

    const order = await waitingIds()
    expect(order.indexOf(richer)).toBeLessThan(order.indexOf(request))
    expect(order.indexOf(request)).toBeLessThan(order.indexOf(poorer))
  })

  // **The tie-break Martin chose** (12-09, "a"), built as the one case where the two orders
  // disagree: the moved song was asked for first and paid for last, so an order on the ask would
  // put it ahead and an order on the first payment puts it behind.
  it('breaks a paid tie on the first standing payment and not on the earlier ask', async () => {
    const early = await freshSong()
    const later = await freshSong()
    // Asked first, and free: it holds nothing yet, so no money of its own can be read.
    const moved = await ask('gabi', early, true)
    // Asked second, as a paid request: its ask and its payment are the same moment.
    const born = await ask('hris', later, false)
    await held('hris', born)
    // Paid for last, which is what this song's money arrived at.
    await tapAccepted('ivan', early, false)
    await held('ivan', moved)

    const movedRow = await requestRow(moved)
    const bornRow = await requestRow(born)
    expect(movedRow).toMatchObject({ is_free: false, amount_minor: 500 })
    expect(bornRow).toMatchObject({ is_free: false, amount_minor: 500 })
    // The ask order is the other way round, which is what makes the assertion below mean something.
    expect(movedRow.asked_at.getTime()).toBeLessThan(bornRow.asked_at.getTime())

    const order = await waitingIds()
    expect(order.indexOf(born)).toBeLessThan(order.indexOf(moved))
  })

  // No regression on the other door: the free choice on a free song is still a free join, and the
  // song stays where it was. Nothing is charged and no payment handle is asked for.
  it('leaves the kind alone when the free door is taken on a free song', async () => {
    const song = await freshSong()
    const request = await ask('jana', song, true)

    const details = await tapAccepted('kiril', song, true)
    expect(details).toMatchObject({ songRequestId: request, free: true })

    expect(await requestRow(request)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      supporters: 2,
    })
    expect(await supportRow(request, 'kiril')).toMatchObject({
      is_free: true,
      amount_minor: 0,
      payment_id: null,
    })
    expect(await paymentCount(request)).toBe(0)
  })

  // The queue's own "ask for it too" carries no door — its button on a free row says the join is
  // free (#992) — so it still takes the row's kind (D196) and moves nothing. The asymmetry is
  // between the two paths, not inside one: what the screen offered is what is taken.
  it('takes the queue join on a free song free, and leaves the song free', async () => {
    const song = await freshSong()
    const request = await ask('lora', song, true)

    const result = await run(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf('mira'),
        songRequestId: request,
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'accepted' })

    expect(await requestRow(request)).toMatchObject({ is_free: true, amount_minor: 0 })
    expect(await paymentCount(request)).toBe(0)
  })

  // The direction that is still refused (D196, Martin 12-07, #992): the free door never reaches a
  // song that already has a live paid request, and a tap that arrives anyway is refused rather than
  // turned into a paid join — the guest asked for nothing to be taken.
  it('still refuses the free door on a song with a live paid request', async () => {
    const song = await freshSong()
    await ask('nina', song, false)

    expect(await tap('oleg', song, true)).toMatchObject({
      status: 'refused',
      code: 'free_not_allowed',
    })
  })

  // **Back to free** (Martin 12-09): the payer takes their ask back while the song still waits, so
  // it holds nothing, returns to the free block and shows no place number again. The asker's own
  // row is untouched throughout, and the song is the one they asked for.
  it('puts a moved song back in the free block when its payer takes their ask back', async () => {
    const song = await freshSong()
    const request = await ask('petia', song, true)
    await tapAccepted('rado', song, false)
    await held('rado', request)
    expect(await publishedPlace(request)).not.toBeNull()
    expect((await ownPlace('petia', request)).place).not.toBeNull()

    await accepted(
      { type: 'song_request.withdraw', sessionHash: sessionOf('rado'), songRequestId: request },
      guest(),
    )

    // The state it was asked in, which the table's own check requires of a free request.
    expect(await requestRow(request)).toMatchObject({
      is_free: true,
      amount_minor: 0,
      price_id: null,
      status: 'waiting',
    })
    expect(await supportRow(request, 'petia')).toMatchObject({ is_free: true, amount_minor: 0 })
    // And the place number is gone from both surfaces that publish one (D165).
    expect(await publishedPlace(request)).toBeNull()
    expect((await ownPlace('petia', request)).place).toBeNull()
  })

  // **Only a moved song.** A song asked for *as* paid that loses all its money stays a paid
  // request: turning it free would invent a free request its asker never made and spend a free slot
  // they never used (D199).
  it('never turns a song asked for as paid into a free one when its money goes: it ends (D207)', async () => {
    const song = await freshSong()
    const request = await ask('sasha', song, false)
    const payment = await held('sasha', request)

    await accepted(
      { type: 'songs.release_hold', paymentId: payment.id, reason: 'hold_expired' },
      worker(),
    )

    expect(await requestRow(request)).toMatchObject({ is_free: false, amount_minor: 500 })
    // Nobody stands behind it any more, so it has ended rather than waited on as a paid song with
    // no money (D207).
    const [ended] = await rows('select status from restro.song_requests where id = $1', [request])
    expect(ended).toMatchObject({ status: 'released' })
  })

  // **The release clock.** The window is the venue's, counted from the newest money standing on the
  // song: the paying guest's own tap, hours after the ask. When that money goes it falls back to the
  // ask, which is the time the song would have carried had nobody paid.
  it("counts a moved song's release window from its payment, and from the ask once it goes", async () => {
    const song = await freshSong()
    const request = await ask('tanya', song, true)
    const asked = await requestRow(request)
    expect(asked.release_by).toEqual(minutesAfter(asked.asked_at, WINDOW_MINUTES))
    // The ask is pushed into the past, as a song asked at the start of the night would be, so the
    // two windows cannot read the same by accident.
    await world.owner.query(
      `update restro.song_requests
          set asked_at = now() - interval '80 minutes',
              release_by = now() - interval '80 minutes' + make_interval(mins => $2)
        where id = $1`,
      [request, WINDOW_MINUTES],
    )

    await tapAccepted('vasil', song, false)
    const payment = await held('vasil', request)

    const paid = await requestRow(request)
    expect(paid.release_by).toEqual(minutesAfter(payment.created_at, WINDOW_MINUTES))
    // Which is the whole window from their tap, and so later than the ask-based time.
    expect(paid.release_by?.getTime()).toBeGreaterThan(
      minutesAfter(paid.asked_at, WINDOW_MINUTES).getTime(),
    )

    await accepted(
      { type: 'songs.release_hold', paymentId: payment.id, reason: 'hold_expired' },
      worker(),
    )

    const back = await requestRow(request)
    expect(back.release_by).toEqual(minutesAfter(back.asked_at, WINDOW_MINUTES))
    // The money went, so the song is free again and the window is the one it was asked with.
    expect(back).toMatchObject({ is_free: true, amount_minor: 0, price_id: null })
  })
})
