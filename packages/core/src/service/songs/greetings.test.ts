// Greetings on a real Postgres (ticket #1086; D203): a greeting is its own order, so this file is
// about one order's row, its own hold, its own mark and the song it names — never about a field on
// a song. Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this
// folder is.
//
// The ticket's acceptance, one test each:
// 1. a greeting ordered alone is its own row and never enters the song queue or the awaiting set;
// 2. the fourth greeting still waiting for the DJ is refused by name, and the cap counts what
//    waits and not what the guest has bought;
// 3. each attachment refusal by name: not theirs, not a song, already settled;
// 4. a greeting is captured by its own said-mark and by nothing else;
// 5. a song played with its greeting unsaid takes the song's money alone;
// 6. a greeting the DJ will not read is released at once;
// 7. the window is counted from the greeting's own payment, and from its ask where the venue gives
//    greetings away.
// And no greeting text reaches any screen in the room before the DJ's, the money a guest is shown
// equals the money held (#735), and a second ask on a greeting is refused by name and holds
// nobody's money (#748).
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { orderGreeting as orderGreetingAs, readGuestSongs } from './guest'
import { readSongQueue } from './read'
import { MARK_UNDO_MS, songPaymentStep } from './rows'
import { cardOf, confirmCard, confirmCardIfPaid } from './test-cards'

/** The two halves of `songPaymentStep`'s input, read off the stored rows rather than retyped. */
type StepRequest = Parameters<typeof songPaymentStep>[0]
type StepSupport = Parameters<typeof songPaymentStep>[1]

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Alpha', 'Bravo', 'Charlie', 'Delta'] as const
const WORDS = 'Happy birthday Ana, love from the third floor'
/** The venue's release window for this file, long enough that nothing here is swept mid-test. */
const RELEASE_MINUTES = 90

describe.skipIf(!hasDatabase)('greetings (as the restro_app role)', () => {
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
    (await applyService(world.app, await seenNow(world, command), context)).result
  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = await run(command, context)
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }
  const rows = async (text: string, params: readonly unknown[] = []) =>
    (await world.owner.query(text, [...params])).rows as Record<string, unknown>[]

  const readQueue = async () => {
    const read = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-greetings' },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.queue
  }
  const guestRead = async (who: string) => {
    const read = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    if (read === null) throw new Error('no venue')
    return read
  }

  /** An ask with its card confirmed, which is when a paid one reaches the DJ (D207). */
  async function askSong(who: string, title: string): Promise<string> {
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
    const id = details.songRequestId as string
    await confirmCardIfPaid(world, id, sessionOf(who))
    return id
  }
  const greetingOrder = (who: string, text: string, attachedToId?: string) => ({
    type: 'song_request.order_greeting',
    actionId: randomUUID(),
    sessionHash: sessionOf(who),
    greetingText: text,
    handleHash: handleOf(who),
    ...(attachedToId === undefined ? {} : { attachedToId }),
  })
  async function orderGreeting(who: string, text: string, attachedToId?: string): Promise<string> {
    const details = await accepted(greetingOrder(who, text, attachedToId), guest())
    const id = details.songRequestId as string
    await confirmCardIfPaid(world, id, sessionOf(who))
    return id
  }

  /**
   * What the worker would do with this guest's hold on this request at the given moment, read off
   * the stored rows: the asker's `song_supports` row is the one that carries their money.
   */
  const paymentStepOf = async (requestId: string, at: Date) => {
    const [row] = await rows(
      `select r.status, r.marked_at, s.withdrawn_at, s.amount_minor::int as amount
         from restro.song_requests r
         join restro.song_supports s
           on s.song_request_id = r.id and s.guest_session_hash = r.guest_session_hash
        where r.id = $1`,
      [requestId],
    )
    if (row === undefined) throw new Error('no row')
    const request = { status: row.status, markedAt: row.marked_at } as StepRequest
    const support = {
      withdrawnAt: row.withdrawn_at,
      amountMinor: Number(row.amount),
    } as StepSupport
    return { step: songPaymentStep(request, support, at), amountMinor: support.amountMinor }
  }
  /** Long enough after a mark that the guest's undo has run out. */
  const afterUndo = () => new Date(Date.now() + MARK_UNDO_MS + 60_000)

  beforeAll(async () => {
    world = await openServiceWorld('songs-greetings')
    ownerId = await world.addUser('owner')
    await world.switchSongRequestsOn()
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue', 'ordering.pause'], djId)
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
    // A song and a greeting cost different amounts, so a figure counted twice can never match by
    // coincidence. Both greeting prices are set, and the one a greeting is written at is the tied
    // one (D204, and `greeting-one-price.test.ts` for the pair of them): 300 here, while the 400
    // beside it is the standalone price #1089's migration leaves behind.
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
        sameSongMinutes: 0,
        releaseMinutes: RELEASE_MINUTES,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 5 }, person(djId))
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

  it('a greeting ordered alone is its own row, and never in the song queue or the awaiting set', async () => {
    const id = await orderGreeting('solo', WORDS)
    // It waits in the greetings the DJ has to read, which is not the set and not the queue, and
    // none of the songs' numbers moved for it.
    let read = await readQueue()
    expect(read.greetings.map((row) => row.id)).toEqual([id])
    expect(read.set).toEqual([])
    expect(read.queue).toEqual([])
    expect(read.waiting).toBe(0)

    // A song ordered afterwards fills the set; the greeting still does not.
    const songId = await askSong('amy', 'Alpha')
    read = await readQueue()
    expect(read.greetings.map((row) => row.id)).toEqual([id])
    expect(read.set.map((row) => row.id)).toEqual([songId])
    expect(read.waiting).toBe(1)
    expect(read.set.some((row) => row.kind === 'greeting')).toBe(false)

    const [inSet] = await rows(
      'select count(*)::int as n from restro.song_awaiting where song_request_id = $1',
      [id],
    )
    expect(inSet?.n).toBe(0)
    const [request] = await rows(
      'select status, kind, song_id, attached_to_id, amount_minor::int as amount' +
        ' from restro.song_requests where id = $1',
      [id],
    )
    // Its own row: a greeting's kind, no song of its own, nothing attached, its own price.
    expect(request).toMatchObject({
      status: 'waiting',
      kind: 'greeting',
      song_id: null,
      attached_to_id: null,
      amount: 300,
    })

    // The guest has no place in a queue, and the money they are shown is the money held (#735).
    const mine = (await guestRead('solo')).mine.find((row) => row.id === id)
    expect(mine).toMatchObject({ kind: 'greeting', place: null, attachedToId: null })
    const [payment] = await rows(
      'select amount_minor::int as amount from restro.payments where song_request_id = $1',
      [id],
    )
    expect(mine?.amountMinor).toBe(300)
    expect(mine?.amountMinor).toBe(payment?.amount)

    // Reading it out is the DJ's one tap, and it ends the order without an awaiting-play row.
    await accepted({ type: 'songs.mark_played', songRequestId: id }, person(djId))
    read = await readQueue()
    expect(read.greetings).toEqual([])
    // The songs' own counts never saw it: the one song in the set is still the only one waiting.
    expect(read.played).toBe(0)
  })

  // One tap, sent twice before the first was answered: the second waits for the night and then finds
  // the greeting the first one made.
  it('answers the same tap sent twice at once with the one greeting it made', async () => {
    const order = greetingOrder('twice', WORDS)
    // Both have looked for the tap and found nothing by the time either gets the night.
    const night = await world.owner.connect()
    let answers: Awaited<ReturnType<typeof run>>[]
    try {
      await night.query('begin')
      await night.query('select 1 from restro.song_nights where venue_id = $1 for update', [
        world.venueId,
      ])
      const taps = Promise.all([run(order, guest()), run(order, guest())])
      taps.catch(() => undefined)
      await vi.waitFor(
        async () => {
          const [blocked] = await rows(
            `select count(*)::int as n from pg_stat_activity
              where application_name = 'restro-core-songs-greetings-tests'
                and wait_event_type = 'Lock'`,
          )
          expect(blocked?.n).toBe(2)
        },
        { timeout: 1_500, interval: 10 },
      )
      await night.query('commit')
      answers = await taps
    } finally {
      await night.query('rollback')
      night.release()
    }
    expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted'])
    const made = answers.map(
      (answer) => (answer as unknown as { details: { songRequestId: string } }).details,
    )
    expect(made[0]?.songRequestId).toBe(made[1]?.songRequestId)
    expect(made.filter((details) => 'repeated' in details)).toHaveLength(1)
    await confirmCardIfPaid(world, made[0]?.songRequestId as string, sessionOf('twice'))
    await accepted(
      { type: 'songs.mark_played', songRequestId: made[0]?.songRequestId },
      person(djId),
    )
  })

  // A first order whose answer was lost, then other words under a new action id (issue 1422). Its
  // handle was made for that one answer and is never sent again, so its card form cannot be opened.
  it('gives no second way into an order whose answer was lost, and the DJ reads only the paid one', async () => {
    const order = (actionId: string, greetingText: string) =>
      orderGreetingAs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actionId,
        sessionHash: sessionOf('lost-words'),
        greetingText,
        seenMinor: 300,
      })
    const firstAction = randomUUID()
    const first = await order(firstAction, 'Old words')
    const again = await order(firstAction, 'New words')
    expect(again).toMatchObject({ status: 'accepted', details: { repeated: true } })
    expect(again.paymentHandle).toBeUndefined()
    const second = await order(randomUUID(), 'New words')
    expect(second.paymentHandle).toEqual(expect.any(String))
    const idOf = (result: typeof first) =>
      (result as unknown as { details: { songRequestId: string } }).details.songRequestId
    await confirmCard(world, idOf(second), sessionOf('lost-words'))
    const listed = (await readQueue()).greetings.map((row) => row.id)
    expect(listed).toContain(idOf(second))
    expect(listed).not.toContain(idOf(first))
    expect((await cardOf(world, idOf(first), sessionOf('lost-words'))).state).toBe('priced')
    await accepted({ type: 'songs.mark_played', songRequestId: idOf(second) }, person(djId))
  })

  it('refuses the fourth greeting a guest has waiting, by name, and holds nothing for it', async () => {
    const first = await orderGreeting('lim', 'One')
    await orderGreeting('lim', 'Two')
    await orderGreeting('lim', 'Three')
    const refused = await run(greetingOrder('lim', 'Four'), guest())
    expect(refused).toMatchObject({ status: 'refused', code: 'greeting_limit_reached' })

    // Three holds, not four: nothing was opened for the order that was refused.
    const held = await rows(
      `select p.id from restro.payments p
         join restro.song_requests r on r.id = p.song_request_id
        where r.guest_session_hash = $1`,
      [sessionOf('lim')],
    )
    expect(held).toHaveLength(3)

    // The cap counts what is waiting for the DJ and not what the guest has bought tonight: once
    // the DJ has read one out, there is room for another (D203).
    await accepted({ type: 'songs.mark_played', songRequestId: first }, person(djId))
    const fourth = await orderGreeting('lim', 'Four, after the first was read')
    expect(fourth).toMatch(/^sq_/)
  })

  it('refuses an attachment that is not theirs, is not a song, or has already settled — each by name', async () => {
    const theirs = await askSong('bea', 'Bravo')
    // Another guest's request is not a song this guest may name, and the refusal says nothing
    // about whose it is.
    expect(await run(greetingOrder('cal', WORDS, theirs), guest())).toMatchObject({
      status: 'refused',
      code: 'attachment_not_yours',
    })
    // Nor is a request this venue does not hold at all.
    expect(await run(greetingOrder('cal', WORDS, newId('sq')), guest())).toMatchObject({
      status: 'refused',
      code: 'attachment_not_yours',
    })

    // A greeting is not a song, so one greeting may not hang off another.
    const words = await orderGreeting('cal', 'Words of their own')
    expect(await run(greetingOrder('cal', WORDS, words), guest())).toMatchObject({
      status: 'refused',
      code: 'attachment_not_a_song',
    })

    // A song that has already played has no reading left to join: the order is refused rather
    // than quietly read on its own (D203).
    const gone = await askSong('cal', 'Charlie')
    await accepted({ type: 'songs.mark_played', songRequestId: gone }, person(djId))
    expect(await run(greetingOrder('cal', WORDS, gone), guest())).toMatchObject({
      status: 'refused',
      code: 'attachment_settled',
    })

    // The attachment that is their own waiting song is taken, and the DJ sees what it names.
    const mine = await askSong('cal', 'Alpha')
    const greeting = await orderGreeting('cal', 'With this one, please', mine)
    const tray = (await readQueue()).greetings.find((row) => row.id === greeting)
    expect(tray?.attachedTo).toMatchObject({ songRequestId: mine, title: 'Alpha' })
  })

  it('takes a greeting’s money on its own said-mark and on nothing else', async () => {
    const song = await askSong('eve', 'Bravo')
    const greeting = await orderGreeting('eve', 'Words for Eve', song)

    // Before the mark, both holds wait: the greeting's own tap is the only thing that can take it.
    expect(await paymentStepOf(greeting, afterUndo())).toMatchObject({ step: 'wait' })
    expect(await paymentStepOf(song, afterUndo())).toMatchObject({ step: 'wait' })

    await accepted({ type: 'songs.mark_played', songRequestId: greeting }, person(djId))
    // The greeting's whole hold is taken once the guest's undo has run out, and no part of it is
    // kept back for anything else: a greeting is one order, whole.
    expect(await paymentStepOf(greeting, afterUndo())).toEqual({
      step: 'capture',
      amountMinor: 300,
    })
    // The song it named is untouched by that tap: still unsettled with the DJ, waiting to be
    // played, and still holding its own money.
    const [songRow] = await rows(
      'select status, settled_at from restro.song_requests where id = $1',
      [song],
    )
    expect(songRow).toMatchObject({ status: 'with_dj', settled_at: null })
    expect(await paymentStepOf(song, afterUndo())).toMatchObject({ step: 'wait' })

    // And the greeting's own row is ended by it, with the attachment it was ordered with intact.
    const [row] = await rows(
      'select status, attached_to_id, settled_at from restro.song_requests where id = $1',
      [greeting],
    )
    expect(row).toMatchObject({ status: 'played', attached_to_id: song })
    expect(row?.settled_at).not.toBeNull()
  })

  it('plays a song whose greeting is still unsaid and takes the song’s money alone', async () => {
    // Not a song played earlier in this file: that one is closed for its minute (D209).
    const song = await askSong('fay', 'Delta')
    const greeting = await orderGreeting('fay', 'Words for Fay', song)
    await accepted({ type: 'songs.mark_played', songRequestId: song }, person(djId))

    // The song's price, and only the song's price: there is no greeting riding on this hold.
    expect(await paymentStepOf(song, afterUndo())).toEqual({ step: 'capture', amountMinor: 500 })
    // The greeting is where it was — waiting for the DJ, holding its own money, due its own mark.
    const [row] = await rows('select status, settled_at from restro.song_requests where id = $1', [
      greeting,
    ])
    expect(row).toMatchObject({ status: 'waiting', settled_at: null })
    expect(await paymentStepOf(greeting, afterUndo())).toMatchObject({ step: 'wait' })
    expect((await readQueue()).greetings.map((r) => r.id)).toContain(greeting)
  })

  it('releases a greeting the DJ will not read at once, with its reason', async () => {
    const id = await orderGreeting('gus', 'Words from Gus')
    await accepted(
      { type: 'songs.mark_not_played', songRequestId: id, reason: 'not_for_tonight' },
      person(djId),
    )
    const [row] = await rows(
      'select status, reason, settled_at from restro.song_requests where id = $1',
      [id],
    )
    expect(row).toMatchObject({ status: 'not_played', reason: 'not_for_tonight' })
    expect(row?.settled_at).not.toBeNull()
    // At once: a refusal has no undo window to wait out, so the money goes back on this tick.
    expect(await paymentStepOf(id, new Date())).toMatchObject({ step: 'release' })
    expect((await readQueue()).greetings.map((r) => r.id)).not.toContain(id)
    // Ordering another is the whole of the guest's side of it (D203): no re-send, no second try.
    const again = await orderGreeting('gus', 'Words from Gus, again')
    expect(again).not.toBe(id)
  })

  it('shows no greeting text to anyone but the DJ: not to the guest, not in the Log, not to a role without the queue', async () => {
    const id = await orderGreeting('hil', 'Secret words for Hil')
    // The guest's own read carries their order and never the words back.
    expect(JSON.stringify(await guestRead('hil'))).not.toContain('Secret words')
    // The DJ's screen is the one place the words show.
    expect((await readQueue()).greetings.find((row) => row.id === id)?.greetingText).toBe(
      'Secret words for Hil',
    )
    // The Log, the venue's other screen, holds the order's id and state and never the words.
    const log = await rows(`select * from restro.log_entries where song_request_id = $1`, [id])
    expect(JSON.stringify(log)).not.toContain('Secret words')
    // A waiter's account reads nothing of the queue.
    const waiterId = await world.addUser('staff')
    await world.addStaff(['tables.open_close', 'ordering.pause'], waiterId)
    const refused = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: waiterId, sessionId: 'sess-waiter' },
    })
    expect(refused).toEqual({ ok: false, code: 'permission_denied' })
  })

  it('refuses a second ask on a greeting and opens no payment row for it (#748)', async () => {
    const id = await orderGreeting('gus', 'More words from Gus')
    const supporterAction = randomUUID()
    const result = await run(
      {
        type: 'song_request.support',
        actionId: supporterAction,
        sessionHash: sessionOf('ivo'),
        songRequestId: id,
        handleHash: handleOf('ivo'),
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'not_supportable' })

    // The point of that ticket: nothing of the second guest's money is held for a place that does
    // not exist. The order's own hold is the only payment row it ever had, and nothing carries the
    // refused action's id.
    const held = await rows(
      'select id, action_id from restro.payments where song_request_id = $1',
      [id],
    )
    expect(held).toHaveLength(1)
    expect(held.map((row) => row.action_id)).not.toContain(supporterAction)
    const supports = await rows(
      'select guest_session_hash from restro.song_supports where song_request_id = $1',
      [id],
    )
    expect(supports.map((row) => row.guest_session_hash)).toEqual([sessionOf('gus')])
    const [request] = await rows('select supporters from restro.song_requests where id = $1', [id])
    expect(request?.supporters).toBe(1)
  })

  // Last, because it changes what the venue charges for a greeting and leaves it given away.
  it('counts the window from the greeting’s own payment, and from its ask where it is given away', async () => {
    const paid = await orderGreeting('jan', 'Words from Jan')
    const [window] = await rows(
      `select r.release_by - p.created_at = make_interval(mins => $2) as from_payment,
              r.release_by - r.asked_at = make_interval(mins => $2) as from_ask
         from restro.song_requests r
         join restro.payments p on p.song_request_id = r.id
        where r.id = $1`,
      [paid, RELEASE_MINUTES],
    )
    // One clock (D200, D203): the venue's window from this greeting's own payment. The order and
    // its hold are written in one transaction, so that is the same moment as the ask — and it is
    // the payment that the window is counted from, which is what the sweep then reads.
    expect(window).toMatchObject({ from_payment: true, from_ask: true })

    // Where the venue gives greetings away there is no payment at all, and the ask is the clock.
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        greetingMinor: null,
      },
      person(ownerId),
    )
    await accepted({ type: 'song_settings.set', freeGreetingsOn: true }, person(ownerId))
    const free = await orderGreeting('jan', 'Free words from Jan')
    const [given] = await rows(
      `select r.is_free, r.amount_minor::int as amount,
              r.release_by - r.asked_at = make_interval(mins => $2) as from_ask,
              (select count(*)::int from restro.payments where song_request_id = r.id) as payments
         from restro.song_requests r where r.id = $1`,
      [free, RELEASE_MINUTES],
    )
    expect(given).toMatchObject({ is_free: true, amount: 0, from_ask: true, payments: 0 })
  })

  it('marks a greeting with songs.greeting alone, and a song with songs.play or songs.refuse', async () => {
    const holding = async (key: string) => {
      const userId = await world.addUser('member')
      const staffMemberId = await world.addStaff([], userId)
      await world.owner.query(
        `update restro.roles set permissions = $3
          where tenant_id = $1 and id in (select role_id from restro.role_assignments
                                           where tenant_id = $1 and staff_member_id = $2)`,
        [world.tenantId, staffMemberId, [key]],
      )
      return person(userId)
    }
    const play = await holding('songs.play')
    const refuse = await holding('songs.refuse')
    const greeter = await holding('songs.greeting')
    const echo = newId('sg')
    await world.owner.query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Echo', 'A Band', 'restro', 'system', 'test-seed')`,
      [echo, `ref-${echo}`],
    )
    songs.set('Echo', echo)
    const song = await askSong('marks-song', 'Echo')
    const greeting = await orderGreeting('marks-greeting', WORDS)
    const mark = (type: string, songRequestId: string, reason?: string) => ({
      type,
      songRequestId,
      ...(reason === undefined ? {} : { reason }),
    })
    const denied = async (command: Record<string, unknown>, context: ServiceContext) =>
      expect(await run(command, context), String(command.type)).toMatchObject({
        code: 'permission_denied',
      })

    await denied(mark('songs.mark_played', greeting), play)
    await denied(mark('songs.mark_not_played', greeting, 'not_in_library'), refuse)
    await denied(mark('songs.mark_played', song), greeter)
    await denied(mark('songs.mark_not_played', song, 'not_in_library'), greeter)
    await denied(mark('songs.mark_played', song), refuse)
    await denied(mark('songs.mark_not_played', song, 'not_in_library'), play)

    await accepted(mark('songs.mark_played', greeting), greeter)
    await denied(mark('songs.undo_mark', greeting), play)
    await accepted(mark('songs.undo_mark', greeting), greeter)
    await accepted(mark('songs.mark_played', song), play)
    await denied(mark('songs.undo_mark', song), greeter)
    await accepted(mark('songs.undo_mark', song), play)
    await accepted(mark('songs.mark_not_played', song, 'not_in_library'), refuse)
    await accepted(mark('songs.mark_not_played', greeting, 'not_in_library'), greeter)
  })
})
