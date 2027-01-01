// A paid song or greeting reaches the DJ only once a guest's card is confirmed (#1208, D207), on a
// real Postgres as the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every
// integration test of this folder is.
//
// **What D207 decided.** Martin was asked whether a paid song should reach the DJ only after the card
// is confirmed: "Yes, after confirm". The scene behind it is a guest who picks a song, opens the card
// form and puts the phone away: the song stood on the DJ's screen, the DJ could play it, and nobody
// paid. So a request **stands** only while at least one guest behind it asked free or has a hold
// that stands, and a request that does not stand is in no queue, in no count, in no published file,
// and can be marked by nobody.
//
// What else is held here, because each is the same rule seen from another side:
//
// - the hold landing is what fills the DJ's set, as an ask does;
// - a free song moves to the paid block when the paying guest's card is confirmed, never at the tap;
// - a request whose last card has gone ends at once, so the song can be asked for again;
// - a request that has money taken on it never ends that way, whatever its other cards did;
// - a guest whose payment is over may ask for the same song again, and the payment they asked again
//   over is money nobody wants: it is let go, and never held, taken or counted (#1233).
import { createHash, randomUUID } from 'node:crypto'

import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { readSongQueueFile } from './queue-file'
import { readSongQueue } from './read'
import { SONG_TAKE_AFTER_MS } from './rows'
import { cardOf, confirmCard, endCard, heldReading, openCardForm, workerRuns } from './test-cards'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const PRICE = 500

describe.skipIf(!hasDatabase)('a paid request and the DJ (D207, as the restro_app role)', () => {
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

  /** A tap on a song through the door the guest chose, whether or not it is there already. */
  const tap = (who: string, songId: string, door: 'paid' | 'free') =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId,
        ...(door === 'free' ? { free: true } : { handleHash: handleOf(who) }),
      },
      guest(),
    )
  async function ask(who: string, songId: string, door: 'paid' | 'free'): Promise<string> {
    const result = await tap(who, songId, door)
    expect(result.status, `${who} asks: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as unknown as { details: { songRequestId: string } }).details.songRequestId
  }
  const orderGreeting = (who: string) =>
    run(
      {
        type: 'song_request.order_greeting',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        greetingText: `Hello from ${who}`,
        handleHash: handleOf(who),
      },
      guest(),
    )
  async function greet(who: string): Promise<string> {
    const result = await orderGreeting(who)
    expect(result.status, `${who} greets: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as unknown as { details: { songRequestId: string } }).details.songRequestId
  }
  const withdraw = (who: string, songRequestId: string) =>
    accepted({ type: 'song_request.withdraw', sessionHash: sessionOf(who), songRequestId }, guest())
  const form = (who: string, id: string) => openCardForm(world, id, sessionOf(who))
  const confirm = (who: string, id: string) => confirmCard(world, id, sessionOf(who))
  const end = (who: string, id: string, reason: string) =>
    endCard(world, id, sessionOf(who), reason)

  const setSize = (awaitingSetSize: number) =>
    accepted({ type: 'songs.set_awaiting_size', awaitingSetSize }, person(djId))
  const setPrice = (requestMinor: number) =>
    accepted({ type: 'song_prices.set', requestMinor, greetingMinor: 300 }, person(ownerId))
  const mark = (id: string, played: boolean) =>
    run(
      played
        ? { type: 'songs.mark_played', songRequestId: id }
        : { type: 'songs.mark_not_played', songRequestId: id, reason: 'not_my_set' },
      person(djId),
    )
  const undo = (id: string) =>
    accepted({ type: 'songs.undo_mark', songRequestId: id }, person(djId))

  const requestRow = async (id: string) =>
    (
      await rows(
        `select status, reason, is_free, amount_minor::int as amount_minor, price_id, supporters,
                settled_at, release_by
           from restro.song_requests where id = $1`,
        [id],
      )
    )[0] as { status: string; settled_at: Date | null } & Record<string, unknown>
  const statusOf = async (id: string) => (await requestRow(id)).status
  const logOf = (id: string, kind: string) =>
    rows(
      `select from_state, to_state, reason, details from restro.log_entries
        where song_request_id = $1 and kind = $2 order by seq`,
      [id, kind],
    )

  /** Everything the venue, the room and one guest read of this request, in one look. */
  async function seen(id: string, who: string) {
    const dj = await readSongQueue(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: djId, sessionId: 'sess-confirmed-card' },
    })
    if (!dj.ok) throw new Error(`refused: ${dj.code}`)
    const file = await readSongQueueFile(world.app, world.tenantId, world.venueId, new Date())
    if (file === null) throw new Error('no queue file')
    const own = await readGuestSongs(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      sessionHash: sessionOf(who),
    })
    const mine = own?.mine.find((row) => row.id === id)
    if (mine === undefined) throw new Error(`${id} is not ${who}'s`)
    const has = (list: readonly { readonly id: string }[]) => list.some((row) => row.id === id)
    return {
      set: has(dj.queue.set),
      queue: has(dj.queue.queue),
      tray: has(dj.queue.greetings),
      waiting: dj.queue.waiting,
      fileWithDj: has(file.with_dj),
      fileWaiting: has(file.waiting),
      filePlace: file.waiting.find((row) => row.id === id)?.place ?? null,
      fileTotal: file.waiting_total,
      place: mine.place,
      ahead: mine.ahead,
    }
  }
  const NOWHERE = {
    set: false,
    queue: false,
    tray: false,
    fileWithDj: false,
    fileWaiting: false,
    filePlace: null,
    place: null,
    ahead: null,
  }

  /** Sweeps the night aside, as its own end would, so the next test starts on an empty one. */
  async function emptyNight() {
    await world.owner.query(
      `update restro.song_awaiting set left_at = now() where venue_id = $1 and left_at is null`,
      [world.venueId],
    )
    await world.owner.query(
      `update restro.song_requests
          set status = 'swept', reason = 'night_ended', settled_at = now(), release_by = null
        where venue_id = $1 and settled_at is null`,
      [world.venueId],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-confirmed-card')
    ownerId = await world.addUser('owner')
    djId = await world.addUser('staff')
    await world.addStaff(['songs.queue'], djId)
    await world.switchSongRequestsOn()
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    await setPrice(PRICE)
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        freeRequestsOn: true,
        greetingsOn: true,
        freeRequestsPerGuest: 20,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
  }, 180_000)

  beforeEach(async () => {
    await emptyNight()
    await setPrice(PRICE)
    await setSize(3)
  })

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

  describe('reaching the DJ', () => {
    it('keeps an unpaid song out of every list, and puts it with the DJ once the card holds', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      expect(await seen(id, 'ana')).toEqual({ ...NOWHERE, waiting: 0, fileTotal: 0 })
      // The card form being open is not money held.
      await form('ana', id)
      expect(await seen(id, 'ana')).toEqual({ ...NOWHERE, waiting: 0, fileTotal: 0 })
      expect(await statusOf(id)).toBe('waiting')

      await confirm('ana', id)
      expect(await statusOf(id)).toBe('with_dj')
      expect(await seen(id, 'ana')).toEqual({
        ...NOWHERE,
        set: true,
        fileWithDj: true,
        waiting: 1,
        fileTotal: 0,
      })
    })

    it('keeps an unpaid greeting out of the tray, and out of the count ahead of another', async () => {
      const unpaid = await greet('ana')
      await form('ana', unpaid)
      const paid = await greet('boris')
      await confirm('boris', paid)
      expect(await seen(unpaid, 'ana')).toMatchObject(NOWHERE)
      // Nobody is ahead of Boris: the greeting ordered before it holds nothing.
      expect(await seen(paid, 'boris')).toMatchObject({ tray: true, ahead: 0 })

      await confirm('ana', unpaid)
      expect(await seen(unpaid, 'ana')).toMatchObject({ tray: true, ahead: 0 })
      expect(await seen(paid, 'boris')).toMatchObject({ tray: true, ahead: 1 })
    })

    it('gives an unpaid song no place behind a full set, and a paid one the same place everywhere', async () => {
      await setSize(1)
      await confirm('ana', await ask('ana', await freshSong(), 'paid'))
      const unpaid = await ask('boris', await freshSong(), 'paid')
      await form('boris', unpaid)
      const paid = await ask('clara', await freshSong(), 'paid')
      await confirm('clara', paid)

      expect(await seen(unpaid, 'boris')).toEqual({ ...NOWHERE, waiting: 2, fileTotal: 1 })
      // First, although a song asked for earlier has a card form open.
      expect(await seen(paid, 'clara')).toMatchObject({
        queue: true,
        fileWaiting: true,
        filePlace: 1,
        place: 1,
      })

      await confirm('boris', unpaid)
      const first = await seen(unpaid, 'boris')
      const second = await seen(paid, 'clara')
      expect(first).toMatchObject({ queue: true, waiting: 3, fileTotal: 2 })
      expect([first.place, second.place]).toEqual([1, 2])
      expect([first.filePlace, second.filePlace]).toEqual([1, 2])
    })

    it('leaves a free song alone: it holds nothing, so there is nothing to wait for (D162)', async () => {
      const id = await ask('ana', await freshSong(), 'free')
      expect(await statusOf(id)).toBe('with_dj')
    })

    it('refuses both marks on a request that does not stand, a greeting included', async () => {
      // A full set, so the song would be in the queue behind it if it stood.
      await setSize(1)
      await confirm('filler', await ask('filler', await freshSong(), 'paid'))
      const song = await ask('ana', await freshSong(), 'paid')
      const greeting = await greet('ana')
      for (const id of [song, greeting]) {
        await form('ana', id)
        expect(await mark(id, true)).toMatchObject({ status: 'refused', code: 'request_missing' })
        expect(await mark(id, false)).toMatchObject({ status: 'refused', code: 'request_missing' })
        expect(await statusOf(id)).toBe('waiting')
        await confirm('ana', id)
        expect((await mark(id, true)).status).toBe('accepted')
      }
    })

    it('leaves a song with the DJ whatever its money does, and still takes its mark (D166)', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await confirm('ana', id)
      await end('ana', id, 'hold_expired')
      expect(await seen(id, 'ana')).toMatchObject({ set: true, fileWithDj: true, waiting: 1 })
      expect(await statusOf(id)).toBe('with_dj')
      expect((await mark(id, true)).status).toBe('accepted')
    })
  })

  // The provider's payment stays open for a card until it is cancelled there, after a decline too
  // (#1213). So the form's end owes a cancel, and only the provider's own `released` proves one.
  describe('a card form that is over at Restro and still open at the provider (#1213)', () => {
    /** What the worker's check answers for a reading with this status. */
    async function reads(
      who: string,
      id: string,
      status: 'awaiting_guest' | 'failed' | 'released',
    ) {
      const { reading, ...command } = heldReading(await cardOf(world, id, sessionOf(who)))
      const result = await workerRuns(world, {
        ...command,
        reading: { ...reading, status, heldMinor: 0 },
      })
      expect(result.status, JSON.stringify(result)).toBe('accepted')
      return (result as { details: Record<string, unknown> }).details
    }
    const formTimeOver = async (who: string, id: string) =>
      rows(
        `update restro.payments set session_ends_at = now() - interval '1 second' where id = $1`,
        [(await cardOf(world, id, sessionOf(who))).id],
      )
    const paymentRow = async (who: string, id: string) =>
      (
        await rows(
          'select state, reason, form_values, settled_at from restro.payments where id = $1',
          [(await cardOf(world, id, sessionOf(who))).id],
        )
      )[0]

    it('changes nothing on a decline while the form has time, and takes a second card', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await form('ana', id)
      const before = await paymentRow('ana', id)
      expect(await reads('ana', id, 'failed')).toEqual({ state: 'awaiting_guest', changed: false })
      expect(await paymentRow('ana', id)).toEqual(before)
      expect(before?.form_values).not.toBeNull()
      expect(await statusOf(id)).toBe('waiting')
      await confirm('ana', id)
      expect(await statusOf(id)).toBe('with_dj')
    })

    it.each(['awaiting_guest', 'failed'] as const)(
      'owes the cancel once the time is over and the provider reads %s, and does not say released',
      async (status) => {
        const id = await ask('ana', await freshSong(), 'paid')
        await form('ana', id)
        await formTimeOver('ana', id)
        expect(await reads('ana', id, status)).toMatchObject({ state: 'cancelling', changed: true })
        expect(await paymentRow('ana', id)).toEqual({
          state: 'cancelling',
          reason: 'card_not_completed',
          form_values: null,
          settled_at: null,
        })
        expect((await logOf(id, 'song_request.money')).at(-1)).toMatchObject({
          from_state: 'awaiting_guest',
          to_state: 'cancelling',
          reason: 'card_not_completed',
        })
        // The release is what ends the request, once the provider let the payment go.
        expect(await statusOf(id)).toBe('waiting')
        await end('ana', id, 'card_not_completed')
        expect(await requestRow(id)).toMatchObject({
          status: 'released',
          reason: 'card_not_completed',
        })
      },
    )

    it('still counts a card confirmed just after the time was over', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await form('ana', id)
      await formTimeOver('ana', id)
      await confirm('ana', id)
      expect(await paymentRow('ana', id)).toMatchObject({ state: 'held' })
      expect(await statusOf(id)).toBe('with_dj')
    })

    it('writes released at once when that is what the provider reads', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await form('ana', id)
      expect(await reads('ana', id, 'released')).toMatchObject({ state: 'released' })
      expect(await requestRow(id)).toMatchObject({
        status: 'released',
        reason: 'card_not_completed',
      })
    })

    // Decided against the form's own clock, inside `songs.hold_checked`: asked for from outside, it
    // would cancel a card form a guest still has time on.
    it('refuses `card_not_completed` asked for through songs.hold_unknown', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      const card = await form('ana', id)
      expect(
        await workerRuns(world, {
          type: 'songs.hold_unknown',
          paymentId: card.id,
          reason: 'card_not_completed',
        }),
      ).toMatchObject({ status: 'refused', code: 'invalid_command' })
      expect(await paymentRow('ana', id)).toMatchObject({ state: 'awaiting_guest' })
    })

    it('closes when the other guest leaves during the cancel, and the hold is still let go', async () => {
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      await form('ana', id)
      await formTimeOver('ana', id)
      await reads('ana', id, 'awaiting_guest')
      await withdraw('boris', id)
      expect(await requestRow(id)).toMatchObject({
        status: 'released',
        reason: 'card_not_completed',
      })
      // The payment still owes its cancel, and the worker's release is still written down.
      expect(await paymentRow('ana', id)).toMatchObject({ state: 'cancelling', settled_at: null })
      await end('ana', id, 'card_not_completed')
      expect(await paymentRow('ana', id)).toMatchObject({ state: 'released' })
    })
  })

  describe('a request nobody stands behind any more', () => {
    it.each([
      ['the card form runs out', 'card_not_completed'],
      ['the hold is refused before the form opens', 'hold_refused'],
      ['the hold call has no answer', 'hold_unknown'],
    ])('ends when %s, and the song can be asked for again', async (_what, reason) => {
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      if (reason === 'card_not_completed') await form('ana', id)
      if (reason === 'hold_unknown') {
        const card = await cardOf(world, id, sessionOf('ana'))
        await workerRuns(world, { type: 'songs.hold_unknown', paymentId: card.id })
        // Not over yet: the release is what says the hold is gone.
        expect(await statusOf(id)).toBe('waiting')
      }
      await end('ana', id, reason)

      const ended = await requestRow(id)
      expect(ended).toMatchObject({ status: 'released', reason, release_by: null })
      expect(ended.settled_at).not.toBeNull()
      expect((await logOf(id, 'song_request.status')).at(-1)).toMatchObject({
        from_state: 'waiting',
        to_state: 'not_confirmed',
        reason,
      })

      // The same guest first, and once that one has gone too, another.
      const again = await ask('ana', song, 'paid')
      expect(again).not.toBe(id)
      await end('ana', again, reason)
      const other = await ask('boris', song, 'paid')
      expect(other).not.toBe(again)
      await confirm('boris', other)
      expect(await statusOf(other)).toBe('with_dj')
    })

    it('ends an unpaid greeting too, and gives the guest its slot back', async () => {
      const first = await greet('ana')
      await greet('ana')
      await greet('ana')
      expect(await orderGreeting('ana')).toMatchObject({ code: 'greeting_limit_reached' })
      await end('ana', first, 'card_not_completed')
      expect(await statusOf(first)).toBe('released')
      expect((await logOf(first, 'song_request.status')).at(-1)?.to_state).toBe('not_confirmed')
      await greet('ana')
    })

    it.each([
      ['ana', 'boris'],
      ['boris', 'ana'],
    ])('lives when %s leaves the form and %s’s hold stands', async (leaves, stays) => {
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      await form('ana', id)
      await form('boris', id)
      await end(leaves, id, 'card_not_completed')
      expect(await statusOf(id)).toBe('waiting')
      await confirm(stays, id)
      expect(await statusOf(id)).toBe('with_dj')
    })

    it('keeps its place on the second hold when the first is let go, and ends with the second', async () => {
      await setSize(1)
      await confirm('filler', await ask('filler', await freshSong(), 'paid'))
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      await confirm('ana', id)
      await confirm('boris', id)
      await end('ana', id, 'hold_expired')
      expect(await seen(id, 'boris')).toMatchObject({ queue: true, place: 1, filePlace: 1 })
      await end('boris', id, 'hold_expired')
      expect(await requestRow(id)).toMatchObject({ status: 'released', reason: 'hold_expired' })
    })

    it('ends with the money’s own reason when the last guest who could pay takes their ask back', async () => {
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      await end('ana', id, 'hold_refused')
      expect(await statusOf(id)).toBe('waiting')
      await withdraw('boris', id)
      expect(await requestRow(id)).toMatchObject({ status: 'released', reason: 'hold_refused' })
    })

    it('counts a hold being let go as over: the request ends as the last other guest leaves', async () => {
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      const card = await cardOf(world, id, sessionOf('ana'))
      await workerRuns(world, { type: 'songs.hold_unknown', paymentId: card.id })
      expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('cancelling')
      await withdraw('boris', id)
      expect(await requestRow(id)).toMatchObject({ status: 'released', reason: 'hold_unknown' })
    })

    // No path writes this today: a capture needs a play-mark whose undo has closed. The rows are
    // planted because the Log's line says no payment went through, and that must stay true.
    it('never ends a request with a captured payment on it, its guest’s ask taken back or not', async () => {
      await setSize(1)
      await confirm('filler', await ask('filler', await freshSong(), 'paid'))
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      await ask('clara', song, 'paid')
      const taken = await confirm('ana', id)
      await world.owner.query(
        `update restro.payments
            set state = 'captured', captured_minor = amount_minor, settled_at = now()
          where id = $1`,
        [taken.id],
      )
      await end('boris', id, 'hold_refused')
      expect(await statusOf(id)).toBe('waiting')
      await world.owner.query(
        `update restro.song_supports set withdrawn_at = now()
          where song_request_id = $1 and guest_session_hash = $2`,
        [id, sessionOf('ana')],
      )
      // Now every guest still asking has a dead card, and the money taken is what keeps it.
      await end('clara', id, 'hold_refused')
      expect(await statusOf(id)).toBe('waiting')
      expect((await logOf(id, 'song_request.status')).map((row) => row.to_state)).not.toContain(
        'not_confirmed',
      )
    })

    it('ends after an undone mark where the money went while the DJ had the song', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await confirm('ana', id)
      await end('ana', id, 'hold_expired')
      expect((await mark(id, true)).status).toBe('accepted')
      expect((await undo(id)).status).toBe('released')
      expect(await requestRow(id)).toMatchObject({ status: 'released', reason: 'hold_expired' })
    })

    it('puts a song back with the DJ after an undone mark while its hold stands', async () => {
      const id = await ask('ana', await freshSong(), 'paid')
      await confirm('ana', id)
      expect((await mark(id, true)).status).toBe('accepted')
      expect((await undo(id)).status).toBe('waiting')
      expect(await statusOf(id)).toBe('with_dj')
      // On the DJ's screen and in the room's file again, not only by its status.
      expect(await seen(id, 'ana')).toMatchObject({ set: true, fileWithDj: true, waiting: 1 })
    })

    // The set keeps one row per request, so a second entry reopens it. A plain second insert failed
    // here, and took down with it whatever command was filling the set: the next guest's hold.
    it('records another guest’s hold when an undone song is the next to enter the set', async () => {
      await setSize(1)
      const undone = await ask('ana', await freshSong(), 'paid')
      await confirm('ana', undone)
      const next = await ask('boris', await freshSong(), 'paid')
      await confirm('boris', next)
      // Played, so the second song takes the place; undone, so the first waits behind it.
      expect((await mark(undone, true)).status).toBe('accepted')
      await undo(undone)
      expect([await statusOf(undone), await statusOf(next)]).toEqual(['waiting', 'with_dj'])

      const third = await ask('clara', await freshSong(), 'paid')
      await setSize(2)
      expect(await statusOf(undone)).toBe('with_dj')
      await confirm('clara', third)
      expect((await cardOf(world, third, sessionOf('clara'))).state).toBe('held')
    })
  })

  describe('paying for a song asked for free (D199)', () => {
    /** A free song behind a set of one, with another free song asked for before it. */
    async function freeBehindTheSet() {
      await setSize(1)
      const filler = await ask('filler', await freshSong(), 'free')
      const first = await ask('ahead', await freshSong(), 'free')
      const song = await freshSong()
      const id = await ask('ana', song, 'free')
      return { filler, first, song, id }
    }
    const order = async () =>
      (await readSongQueueFile(world.app, world.tenantId, world.venueId, new Date()))?.waiting.map(
        (row) => row.id,
      )

    it('keeps its free place while the card form is open, and moves when the card holds', async () => {
      const { first, song, id } = await freeBehindTheSet()
      expect(await ask('boris', song, 'paid')).toBe(id)
      await form('boris', id)
      expect(await requestRow(id)).toMatchObject({ is_free: true, amount_minor: 0, price_id: null })
      expect(await order()).toEqual([first, id])
      expect(await seen(id, 'ana')).toMatchObject({ queue: true, place: null, filePlace: null })
      expect((await logOf(id, 'song_request.supported')).at(-1)?.details).not.toHaveProperty(
        'moved',
      )

      await confirm('boris', id)
      expect(await requestRow(id)).toMatchObject({ is_free: false, amount_minor: PRICE })
      expect(await order()).toEqual([id, first])
      expect(await seen(id, 'ana')).toMatchObject({ queue: true, place: 1, filePlace: 1 })
      expect((await logOf(id, 'song_request.money')).at(-1)).toMatchObject({
        to_state: 'held',
        details: { moved: true },
      })
    })

    it('does not move, and does not end, when the card form runs out', async () => {
      const { first, song, id } = await freeBehindTheSet()
      await ask('boris', song, 'paid')
      await form('boris', id)
      await end('boris', id, 'card_not_completed')
      expect(await requestRow(id)).toMatchObject({ is_free: true, status: 'waiting' })
      expect(await order()).toEqual([first, id])
    })

    it('still takes a third guest’s free ask while the form is open, and none once it holds', async () => {
      const { song, id } = await freeBehindTheSet()
      await ask('boris', song, 'paid')
      await form('boris', id)
      expect(await ask('clara', song, 'free')).toBe(id)
      expect(await requestRow(id)).toMatchObject({ is_free: true, supporters: 3 })
      await confirm('boris', id)
      expect(await tap('dimo', song, 'free')).toMatchObject({ code: 'free_not_allowed' })
    })

    it('spends none of the paying guest’s free slots while their card form is open (D193)', async () => {
      const { song, id } = await freeBehindTheSet()
      const limit = (freeRequestsPerGuest: number) =>
        accepted({ type: 'song_settings.set', freeRequestsPerGuest }, person(ownerId))
      await limit(1)
      try {
        await ask('boris', song, 'paid')
        await form('boris', id)
        // The one slot is still theirs, and the ask that uses it is the one that is counted.
        await ask('boris', await freshSong(), 'free')
        expect(await tap('boris', await freshSong(), 'free')).toMatchObject({
          code: 'free_limit_reached',
        })
      } finally {
        await limit(20)
      }
    })

    it.each(['changes', 'clears'])(
      'names the price the guest tapped at when the venue %s it before the hold',
      async (what) => {
        const { song, id } = await freeBehindTheSet()
        const [priced] = await rows(
          'select id from restro.song_prices where venue_id = $1 and ended_at is null',
          [world.venueId],
        )
        await ask('boris', song, 'paid')
        await form('boris', id)
        if (what === 'changes') await setPrice(900)
        else await accepted({ type: 'song_prices.clear' }, person(ownerId))
        await confirm('boris', id)
        expect(await requestRow(id)).toMatchObject({
          is_free: false,
          amount_minor: PRICE,
          price_id: priced?.id,
        })
      },
    )

    // A command's `now()` is its transaction's start, so a price change that began after this tap
    // and committed before the tap read the price leaves a payment a moment older than the row it
    // was charged from. The hold must land all the same, on the row that carries its amount.
    it('finds the price that was charged when its row starts a moment after the payment', async () => {
      const { song, id } = await freeBehindTheSet()
      await setPrice(700)
      await ask('boris', song, 'paid')
      const card = await form('boris', id)
      const [priced] = await rows(
        `update restro.payments p set created_at = pl.started_at - interval '1 millisecond'
           from restro.song_prices pl
          where p.id = $1 and pl.venue_id = $2 and pl.ended_at is null returning pl.id`,
        [card.id, world.venueId],
      )
      await confirm('boris', id)
      expect(await requestRow(id)).toMatchObject({
        is_free: false,
        amount_minor: 700,
        price_id: priced?.id,
      })
    })

    it('becomes a paid request with the DJ too, without leaving the set', async () => {
      await setSize(1)
      const filler = await ask('filler', await freshSong(), 'free')
      const song = await freshSong()
      const id = await ask('ana', song, 'free')
      await ask('boris', song, 'paid')
      await form('boris', id)
      // The DJ gets the free song while the paying guest is still at the form.
      expect((await mark(filler, true)).status).toBe('accepted')
      expect(await requestRow(id)).toMatchObject({ status: 'with_dj', is_free: true })
      await confirm('boris', id)
      expect(await requestRow(id)).toMatchObject({
        status: 'with_dj',
        is_free: false,
        amount_minor: PRICE,
      })
      expect(await seen(id, 'ana')).toMatchObject({ set: true, fileWithDj: true })
      // And the hold is there to be taken when it plays (D163).
      expect((await cardOf(world, id, sessionOf('boris'))).state).toBe('held')
    })

    /** Ana's free song, played by the DJ while Boris is still at the card form for it. */
    async function playedWithAFormOpen() {
      const { song, id } = await freeBehindTheSet()
      await ask('boris', song, 'paid')
      await form('boris', id)
      return { song, id }
    }
    /** The DJ plays it, the given cards land inside the undo window, and the set is full again. */
    async function playedThen(id: string, landing: () => Promise<unknown>) {
      await setSize(3)
      expect(await statusOf(id)).toBe('with_dj')
      expect((await mark(id, true)).status).toBe('accepted')
      await landing()
      // The two songs asked for before it are with the DJ, so an undone one has to wait.
      await setSize(2)
    }

    // The hold finds the song played, and a played song does not change block. Undone, it waits
    // again with that hold standing on it: left free it would hold a guest's money and no place.
    it('moves when the card held on a played song and the DJ then undoes the mark', async () => {
      const { id } = await playedWithAFormOpen()
      await playedThen(id, () => confirm('boris', id))
      expect((await cardOf(world, id, sessionOf('boris'))).state).toBe('held')
      expect(await requestRow(id)).toMatchObject({ status: 'played', is_free: true })

      expect((await undo(id)).status).toBe('waiting')
      expect(await requestRow(id)).toMatchObject({
        status: 'waiting',
        is_free: false,
        amount_minor: PRICE,
      })
      expect(await seen(id, 'ana')).toMatchObject({ queue: true, place: 1, filePlace: 1 })
      expect((await logOf(id, 'song_request.status')).at(-1)).toMatchObject({
        from_state: 'played',
        to_state: 'waiting',
        details: { undone: true, moved: true },
      })
    })

    it('takes the earliest payment when several held on a song that is then undone', async () => {
      const { song, id } = await playedWithAFormOpen()
      const [priced] = await rows(
        'select id from restro.song_prices where venue_id = $1 and ended_at is null',
        [world.venueId],
      )
      await setPrice(700)
      await ask('clara', song, 'paid')
      await form('clara', id)
      // Clara tapped second and their card is confirmed first.
      await playedThen(id, async () => {
        await confirm('clara', id)
        await confirm('boris', id)
      })
      await undo(id)
      expect(await requestRow(id)).toMatchObject({
        is_free: false,
        amount_minor: PRICE,
        price_id: priced?.id,
      })
    })

    it('stays free after an undone mark when the hold has gone by then', async () => {
      const { id } = await playedWithAFormOpen()
      await playedThen(id, async () => {
        await confirm('boris', id)
        await end('boris', id, 'hold_expired')
      })
      expect((await undo(id)).status).toBe('waiting')
      expect(await requestRow(id)).toMatchObject({ is_free: true, amount_minor: 0 })
      expect(await seen(id, 'ana')).toMatchObject({ queue: true, place: null, filePlace: null })
      expect((await logOf(id, 'song_request.status')).at(-1)?.details).toEqual({ undone: true })
    })

    it('does not move for a guest who took their ask back before the card held', async () => {
      const { song, id } = await freeBehindTheSet()
      await ask('boris', song, 'paid')
      await form('boris', id)
      await withdraw('boris', id)
      await confirm('boris', id)
      expect(await requestRow(id)).toMatchObject({ is_free: true, amount_minor: 0 })
      expect((await logOf(id, 'song_request.money')).at(-1)?.details).not.toHaveProperty('moved')
    })

    it('ends when the free guest has gone and the paying guest’s card never held', async () => {
      const { song, id } = await freeBehindTheSet()
      await ask('boris', song, 'paid')
      await form('boris', id)
      await withdraw('ana', id)
      // Nobody stands behind it, and it waits for the one card form still open.
      expect(await statusOf(id)).toBe('waiting')
      expect(await seen(id, 'boris')).toMatchObject(NOWHERE)
      await end('boris', id, 'card_not_completed')
      expect(await requestRow(id)).toMatchObject({
        status: 'released',
        reason: 'card_not_completed',
      })
    })
  })

  // A guest has one row behind a request, so asking again puts the new payment on it and nothing names
  // the first one any more (#1233). What the worker then does is in `song-holds.test.ts`; these are
  // the commands' own answers.
  describe('asking again for a song (#1233)', () => {
    const payment = async (id: string) =>
      (
        await rows(
          `select state, reason, amount_minor::int as amount, currency, provider_payment_ref as ref
             from restro.payments where id = $1`,
          [id],
        )
      )[0] as { state: string; reason: string | null; ref: string }
    /** A song Boris stands behind, waiting below a full set, and Ana's card form open on it. */
    async function joined() {
      await setSize(1)
      await confirm('clara', await ask('clara', await freshSong(), 'paid'))
      const song = await freshSong()
      const id = await ask('boris', song, 'paid')
      await confirm('boris', id)
      await ask('ana', song, 'paid')
      return { song, id, card: await form('ana', id) }
    }

    it('never lets the first payment stand, whatever the provider reads on it', async () => {
      const { song, id, card } = await joined()
      await withdraw('ana', id)
      await ask('ana', song, 'paid')
      const before = await requestRow(id)
      expect(await workerRuns(world, heldReading(card))).toMatchObject({
        status: 'accepted',
        details: { state: 'cancelling' },
      })
      expect(await payment(card.id)).toMatchObject({
        state: 'cancelling',
        reason: 'guest_withdrew',
      })
      expect(await requestRow(id)).toEqual(before)
      // Nor is it ever the one a play-mark takes.
      await setSize(2)
      expect(await mark(id, true)).toMatchObject({ status: 'accepted' })
      await world.owner.query(
        `update restro.song_requests set marked_at = marked_at - interval '2 minutes' where id = $1`,
        [id],
      )
      expect(await workerRuns(world, { type: 'songs.hold_due', paymentId: card.id })).toMatchObject(
        {
          status: 'accepted',
          details: { due: false },
        },
      )
      expect(
        await workerRuns(world, {
          type: 'songs.capture_hold',
          paymentId: card.id,
          capturedMinor: PRICE,
        }),
      ).toMatchObject({ status: 'refused', code: 'capture_not_due' })
    })

    it('gives up only a payment nobody’s row names, when the worker says it was asked over', async () => {
      const { song, id, card } = await joined()
      const over = { type: 'songs.hold_unknown', paymentId: card.id, reason: 'guest_withdrew' }
      expect(await workerRuns(world, over)).toMatchObject({
        status: 'accepted',
        details: { state: 'awaiting_guest', changed: false },
      })
      await withdraw('ana', id)
      await ask('ana', song, 'paid')
      expect(await workerRuns(world, over)).toMatchObject({
        status: 'accepted',
        details: { state: 'cancelling', changed: true },
      })
    })

    it.each(['cancelling', 'released'] as const)(
      'takes a new ask from a guest whose payment is %s, and keeps them one guest',
      async (state) => {
        const { song, id, card } = await joined()
        expect(await tap('ana', song, 'paid')).toMatchObject({
          status: 'refused',
          code: 'already_supporting',
        })
        await workerRuns(world, { type: 'songs.hold_unknown', paymentId: card.id })
        if (state === 'released') await end('ana', id, 'hold_unknown')
        expect(await payment(card.id)).toMatchObject({ state })

        expect(await ask('ana', song, 'paid')).toBe(id)
        const again = await cardOf(world, id, sessionOf('ana'))
        expect(again.id).not.toBe(card.id)
        expect(await requestRow(id)).toMatchObject({ status: 'waiting', supporters: 2 })
        await confirm('ana', id)
        expect((await cardOf(world, id, sessionOf('ana'))).state).toBe('held')
        // Held, it is theirs again: no third payment.
        expect(await tap('ana', song, 'paid')).toMatchObject({ code: 'already_supporting' })
      },
    )

    // The row carries the newest tap's id alone, so an older one that arrives again finds nothing
    // there. Its payment still does, so it opens no other and makes no request, whatever became of the
    // song meanwhile. "That request is already over" is true of the ask it once made; "you already
    // asked for this song" is said only to a guest who still stands behind it.
    it.each([
      ['stands', 'live', 'already_supporting'],
      ['is gone', 'live', 'request_settled'],
      ['is gone', 'over', 'request_settled'],
      ['is gone', 'asked for anew by another guest', 'request_settled'],
    ] as const)(
      'refuses an earlier tap that arrives again: the guest %s, the request %s',
      async (who, state, code) => {
        const { song, id } = await joined()
        await withdraw('ana', id)
        const command = {
          type: 'song_request.ask',
          actionId: randomUUID(),
          sessionHash: sessionOf('ana'),
          songId: song,
          handleHash: handleOf('ana'),
        }
        expect(await run(command, guest())).toMatchObject({ status: 'accepted' })
        await withdraw('ana', id)
        await ask('ana', song, 'paid')
        if (who === 'is gone') await withdraw('ana', id)
        if (state !== 'live') await withdraw('boris', id)
        if (state === 'asked for anew by another guest') await ask('boris', song, 'paid')

        const everything = async () =>
          await rows(
            `select (select count(*)::int from restro.song_requests where venue_id = $1) as requests,
                    (select count(*)::int from restro.payments where venue_id = $1) as payments,
                    (select count(*)::int from restro.log_entries where venue_id = $1) as entries`,
            [world.venueId],
          )
        const before = await everything()
        const again = { ...command, handleHash: handleOf('ana') }
        expect(await run(again, guest())).toMatchObject({ status: 'refused', code })
        // The queue's own "ask for it too" sends its taps by another command.
        if (state === 'live') {
          const { songId: _, ...tapped } = again
          expect(
            await run({ ...tapped, type: 'song_request.support', songRequestId: id }, guest()),
          ).toMatchObject({ status: 'refused', code })
        }
        // Nor does the same id open a greeting's payment.
        const { songId: _, ...words } = again
        const greeting = { type: 'song_request.order_greeting', greetingText: 'Hello' }
        expect(await run({ ...words, ...greeting }, guest())).toMatchObject({
          status: 'refused',
          code: 'request_settled',
        })
        expect(await everything()).toEqual(before)
      },
    )
  })

  describe('two writes at once', () => {
    const inSet = async () =>
      (
        await rows(
          `select count(*)::int as n from restro.song_awaiting
            where venue_id = $1 and left_at is null`,
          [world.venueId],
        )
      )[0]?.n

    // Proves the night's lock: without it both holds go for the set's one free place, and the second
    // fails on the set's unique entry number.
    it('never fills the set above its size when two holds land together', async () => {
      await setSize(1)
      const one = await ask('ana', await freshSong(), 'paid')
      const two = await ask('boris', await freshSong(), 'paid')
      const cards = [await form('ana', one), await form('boris', two)]
      const answers = await world.saveTogether(
        cards.map((card) => () => workerRuns(world, heldReading(card))),
      )
      expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted'])
      expect(await inSet()).toBe(1)
      expect([await statusOf(one), await statusOf(two)].sort()).toEqual(['waiting', 'with_dj'])
    }, 30_000)

    // Either the night's lock or the request's is enough here; without both, the place the mark frees
    // stays empty.
    it('lets two holds on one song and a mark on another meet without a deadlock', async () => {
      await setSize(1)
      const playing = await ask('clara', await freshSong(), 'paid')
      await confirm('clara', playing)
      const song = await freshSong()
      const id = await ask('ana', song, 'paid')
      await ask('boris', song, 'paid')
      const cards = [await form('ana', id), await form('boris', id)]
      const answers = await world.saveTogether([
        ...cards.map((card) => () => workerRuns(world, heldReading(card))),
        () => mark(playing, true),
      ])
      expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted', 'accepted'])
      expect(await inSet()).toBe(1)
      expect(await statusOf(id)).toBe('with_dj')
    }, 30_000)

    // Either the night's lock or the request's is enough here; without both, the hold makes a song paid
    // that has already played.
    it('takes a hold landing on the very song the DJ is marking', async () => {
      const id = await ask('ana', await freshSong(), 'free')
      const [song] = await rows('select song_id from restro.song_requests where id = $1', [id])
      // The song is with the DJ, so the paid join has to have been made before it got there.
      await world.owner.query(
        'update restro.song_awaiting set left_at = now() where song_request_id = $1',
        [id],
      )
      await world.owner.query(`update restro.song_requests set status = 'waiting' where id = $1`, [
        id,
      ])
      await setSize(1)
      await ask('boris', song?.song_id as string, 'paid')
      const card = await form('boris', id)
      const answers = await world.saveTogether([
        () => workerRuns(world, heldReading(card)),
        () => mark(id, true),
      ])
      expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted'])
      expect(await statusOf(id)).toBe('played')
      expect((await cardOf(world, id, sessionOf('boris'))).state).toBe('held')
      // A hold makes a free song paid only while it has not played (D199), whichever came first here.
      const [first] = await rows(
        `select to_state from restro.log_entries
          where song_request_id = $1 and to_state in ('held', 'played') order by seq`,
        [id],
      )
      expect((await requestRow(id)).is_free).toBe(first?.to_state === 'played')
    }, 30_000)
  })

  // Whatever the night does, in whatever order: nothing enters the DJ's set without somebody behind
  // it, nothing that stands is left out while there is room, and nothing whose cards have all gone is
  // left blocking its song. The three facts are read off the rows by their own SQL, never through the
  // condition the code under test reads them by.
  //
  // And the money's own three (#1233, #1241): none is taken without a play-mark that still stands, none
  // is written released before the worker said the provider let it go, and a payment its guest asked
  // again over is never held or taken.
  it('holds over any order of asks, joins, holds, releases, withdrawals and marks', async () => {
    const walkers = ['p-ana', 'p-boris', 'p-clara'] as const
    const step = fc.record({
      what: fc.constantFrom(
        ...(['paid', 'paid', 'paid', 'free', 'free', 'form', 'hold', 'hold', 'hold'] as const),
        ...(['end', 'unknown', 'withdraw', 'played', 'played', 'not_played', 'undo'] as const),
        ...(['size', 'over', 'over', 'over', 'late', 'late'] as const),
      ),
      song: fc.nat({ max: 3 }),
      who: fc.constantFrom(...walkers),
      next: fc.integer({ min: 1, max: 3 }),
    })
    const openRequests = () =>
      rows(
        `select r.id, r.status, r.is_free,
                exists (select 1 from restro.song_supports s
                          join restro.payments p on p.id = s.payment_id
                         where s.song_request_id = r.id and s.withdrawn_at is null
                           and p.state = 'held') as held,
                exists (select 1 from restro.song_supports s
                          left join restro.payments p on p.id = s.payment_id
                         where s.song_request_id = r.id and s.withdrawn_at is null
                           and (s.payment_id is null or p.state = 'held')) as stands,
                not exists (select 1 from restro.song_supports s
                              left join restro.payments p on p.id = s.payment_id
                             where s.song_request_id = r.id and s.withdrawn_at is null
                               and (s.payment_id is null or p.state <> 'released')) as over
           from restro.song_requests r
          where r.venue_id = $1 and r.settled_at is null and r.kind = 'song'`,
        [world.venueId],
      ) as Promise<
        {
          id: string
          status: string
          is_free: boolean
          held: boolean
          stands: boolean
          over: boolean
        }[]
      >

    /** One step of the walk. A step with nothing to act on does nothing, as a stale tap would. */
    async function take(what: string, who: string, songId: string, pick: number) {
      if (what === 'paid' || what === 'free') return await tap(who, songId, what)
      if (['form', 'hold', 'end', 'unknown'].includes(what)) return await card(what, pick)
      if (what === 'played' || what === 'undo') return await play(what, pick)
      if (what === 'over') return await askedOver(pick)
      if (what === 'late') return await takeLate(pick)
      const [live] = await rows(
        `select id from restro.song_requests
          where venue_id = $1 and song_id = $2 order by asked_at desc limit 1`,
        [world.venueId, songId],
      )
      if (live === undefined) return null
      const id = live.id as string
      if (what === 'not_played') return await mark(id, false)
      return await run(
        { type: 'song_request.withdraw', sessionHash: sessionOf(who), songRequestId: id },
        guest(),
      )
    }

    /** The DJ plays one of the songs in front of them, or takes back the last one they marked. */
    async function play(what: string, pick: number) {
      const songs = await rows(
        `select r.id from restro.song_requests r
          where r.venue_id = $1 and r.song_id = any($2::text[]) and r.status = $3
            and (r.marked_at is null or r.marked_at > now() - interval '60 seconds')
          order by r.marked_at desc nulls last, r.asked_at`,
        [world.venueId, tonight, what === 'played' ? 'with_dj' : 'played'],
      )
      const picked = songs[what === 'played' ? pick % Math.max(songs.length, 1) : 0]
      if (picked === undefined) return null
      const id = picked.id as string
      if (what === 'played') return await mark(id, true)
      return await run({ type: 'songs.undo_mark', songRequestId: id }, person(djId))
    }

    /** What a card does, to one of tonight's cards it can still happen to. */
    async function card(what: string, pick: number) {
      const cards = await rows(
        `select p.id, s.song_request_id, s.guest_session_hash
           from restro.payments p
           join restro.song_supports s on s.payment_id = p.id
           join restro.song_requests r on r.id = s.song_request_id
          where r.venue_id = $1 and r.song_id = any($2::text[]) and p.state = any($3::text[])
          order by p.created_at, p.id`,
        [
          world.venueId,
          tonight,
          what === 'form'
            ? ['priced']
            : what === 'hold'
              ? ['priced', 'awaiting_guest']
              : ['priced', 'awaiting_guest', 'held'],
        ],
      )
      const picked = cards[pick % Math.max(cards.length, 1)]
      if (picked === undefined) return null
      const who = walkers.find((name) => sessionOf(name) === picked.guest_session_hash) as string
      if (what === 'form') await form(who, picked.song_request_id as string)
      else if (what === 'hold') await confirm(who, picked.song_request_id as string)
      else {
        if (what === 'end') letGo.add(picked.id as string)
        return await workerRuns(world, {
          paymentId: picked.id,
          ...(what === 'end'
            ? { type: 'songs.release_hold', reason: 'card_not_completed' }
            : { type: 'songs.hold_unknown' }),
        })
      }
      return null
    }
    /** What the provider says, or is made to do, about a payment its guest asked again over. */
    async function askedOver(pick: number) {
      const over = (await money()).filter((row) => !row.named && row.settled_at === null)
      const picked = over[pick % Math.max(over.length, 1)]
      if (picked === undefined) return null
      askedAgain += 1
      if (pick % 3 === 0) {
        letGo.add(picked.id)
        const command = { type: 'songs.release_hold', reason: 'guest_withdrew' }
        return await workerRuns(world, { ...command, paymentId: picked.id })
      }
      if (pick % 3 === 1) {
        return await workerRuns(world, {
          type: 'songs.capture_hold',
          paymentId: picked.id,
          capturedMinor: PRICE,
        })
      }
      const { amount, currency, ref, state } = picked
      return await workerRuns(
        world,
        heldReading({ id: picked.id, amountMinor: amount, currency, ref, state }),
      )
    }

    /** The minute of a play-mark is over and the worker takes what it may, whichever payments it asks for. */
    async function takeLate(pick: number) {
      const played = (await money()).filter((row) => row.status === 'played')
      const id = played[pick % Math.max(played.length, 1)]?.request
      if (id === undefined) return null
      for (const [table, column, key] of [
        ['song_requests', 'marked_at', 'id'],
        ['song_cooldowns', 'last_played_at', 'last_request_id'],
      ]) {
        await world.owner.query(
          `update restro.${table} set ${column} = ${column} - make_interval(secs => $2::float8 / 1000)
            where ${key} = $1`,
          [id, SONG_TAKE_AFTER_MS],
        )
      }
      for (const row of played.filter((each) => each.request === id)) {
        const result = await workerRuns(world, {
          type: 'songs.capture_hold',
          paymentId: row.id,
          capturedMinor: PRICE,
        })
        const may = row.wanted && ['held', 'cancelling', 'captured'].includes(row.state)
        expect(result.status, `a capture of ${row.state}, wanted ${row.wanted}`).toBe(
          may ? 'accepted' : 'refused',
        )
        if (may && row.state !== 'captured') takenLate += 1
      }
      return null
    }

    /** Every payment of tonight's songs, and whether a guest's row still names and wants it. */
    const money = async () =>
      (await rows(
        `select p.id, p.state, p.settled_at, p.amount_minor::int as amount, p.currency,
                p.provider_payment_ref as ref, r.id as request, r.status,
                s.payment_id is not null as named,
                s.payment_id is not null and s.withdrawn_at is null as wanted
           from restro.payments p
           join restro.song_requests r on r.id = p.song_request_id
           left join restro.song_supports s on s.song_request_id = r.id and s.payment_id = p.id
          where r.venue_id = $1 and r.song_id = any($2::text[])
          order by p.created_at, p.id`,
        [world.venueId, tonight],
      )) as unknown as {
        id: string
        state: string
        settled_at: Date | null
        amount: number
        currency: string
        ref: string | null
        request: string
        status: string
        named: boolean
        wanted: boolean
      }[]
    /** The payments the worker said the provider had let go. */
    let letGo = new Set<string>()
    let tonight: string[] = []

    // How often the walk reached what it is here to prove.
    let paidEntered = 0
    let movedToPaid = 0
    let askedAgain = 0
    let takenLate = 0
    // Every walk ends the same way: cards go through, the DJ plays what is in front of them and the
    // money is taken, so that each one proves something of that too.
    const nightsEnd = (
      ['size', 'hold', 'hold', 'hold', 'played', 'played', 'late', 'late'] as const
    ).map((what, index) => ({ what, song: index % 2, who: 'p-ana' as const, next: 3 }))
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 25, maxLength: 40, size: 'max' }),
        async (steps) => {
          await emptyNight()
          // The DJ's set starts full, with two free songs waiting below it: a song that has reached the
          // DJ takes no paid join any more, so only a waiting one can be paid for.
          let size = 1
          await setSize(size)
          const songs = [await freshSong(), await freshSong(), await freshSong(), await freshSong()]
          const filler = await freshSong()
          tonight = [...songs, filler]
          await ask('filler', filler, 'free')
          await ask('filler', songs[0] as string, 'free')
          await ask('filler', songs[1] as string, 'free')
          // One guest has asked again already, over a payment left at any point of its way: the walk
          // seldom makes one of its own, and what becomes of it is what the walk is here to prove.
          const [{ who: again, next: reached }] = steps as [(typeof steps)[number]]
          const joined = await ask(again, songs[0] as string, 'paid')
          if (reached === 2) await form(again, joined)
          if (reached === 3) await confirm(again, joined)
          await withdraw(again, joined)
          await ask(again, songs[0] as string, 'paid')
          let before = new Set<string>()
          let free = new Set<string>()
          letGo = new Set()
          let states = new Map((await money()).map((row) => [row.id, row.state]))
          for (const [index, { what, song, who, next }] of [...steps, ...nightsEnd].entries()) {
            if (what === 'size') {
              size = next
              await setSize(size)
            } else {
              const answer = await take(what, who, songs[song] as string, next + song)
              if (answer?.status === 'refused') expect(answer.code).not.toBe('busy')
              // The walk is over in seconds, so every undo in it is inside the minute, and nothing
              // can have taken the song's place by then: this venue set no pause of its own (D209).
              if (what === 'undo' && answer !== null) {
                expect(answer.status, `step ${index}: an undo inside the minute`).toBe('accepted')
              }
            }

            const now = await openRequests()
            const at = `step ${index} (${what} ${who} ${song})`
            const cards = await money()
            for (const row of cards) {
              if (row.state === 'captured') {
                expect(row, `${at}: taken without a play-mark`).toMatchObject({
                  status: 'played',
                  wanted: true,
                })
              }
              if (row.state === 'released') {
                expect(letGo.has(row.id), `${at}: released before the provider let it go`).toBe(
                  true,
                )
              }
              if (!row.named && states.get(row.id) !== 'held') {
                expect(row.state, `${at}: a payment asked again over came to stand`).not.toBe(
                  'held',
                )
              }
            }
            states = new Map(cards.map((row) => [row.id, row.state]))
            const withDj = now.filter((row) => row.status === 'with_dj')
            for (const row of withDj.filter((each) => !before.has(each.id))) {
              expect(row.stands, `${at}: entered the set with nobody behind it`).toBe(true)
              if (!row.is_free && row.held) paidEntered += 1
            }
            movedToPaid += now.filter((row) => free.has(row.id) && !row.is_free).length
            const waiting = now.filter((row) => row.status === 'waiting')
            if (withDj.length < size) {
              expect(
                waiting.filter((row) => row.stands),
                `${at}: left out while there is room`,
              ).toEqual([])
            }
            expect(
              waiting.filter((row) => row.over),
              `${at}: still open with every card gone`,
            ).toEqual([])
            expect(
              waiting.filter((row) => row.is_free && row.held),
              `${at}: a guest's hold on a song left in the free block`,
            ).toEqual([])
            const file = await readSongQueueFile(
              world.app,
              world.tenantId,
              world.venueId,
              new Date(),
            )
            const standing = waiting.filter((row) => row.stands).map((row) => row.id)
            expect(file?.waiting.map((row) => row.id).sort(), `${at}: the published queue`).toEqual(
              standing.sort(),
            )
            expect(file?.waiting_total, `${at}: the published count`).toBe(standing.length)
            before = new Set(withDj.map((row) => row.id))
            free = new Set(now.filter((row) => row.is_free).map((row) => row.id))
          }
        },
      ),
      // Reported as found: each of these walks is a night on Postgres, and shrinking one takes minutes.
      { numRuns: 25, endOnFailure: true },
    )
    // The walk is worth something only if paid songs did reach the DJ in it, and free ones were paid
    // for. A free ask alone reaches the DJ too, and proves nothing here. The same goes for a payment
    // asked again over and for money taken.
    expect(paidEntered).toBeGreaterThan(0)
    expect(movedToPaid).toBeGreaterThan(0)
    expect(askedAgain).toBeGreaterThan(0)
    expect(takenLate).toBeGreaterThan(0)
  }, 180_000)
})
