// A venue that has set no price takes every song request free (#982, D196): on a real Postgres, as
// the restro_app role. Skipped without a database (`DATABASE_URL_OWNER`), as every integration test
// of this folder is.
//
// This is the door #968 found shut from both sides, and nothing before #982 ever walked through it:
//
// 1. the owner's switch: `song_settings.set { requestsOn: true }` is taken with no price set, and
//    logged like any other settings change (the guard that refused it is gone);
// 2. the guest's ask: no `free` flag is sent and none is needed — the **price** decides. The
//    request is stored free, at no amount, with no price row behind it and no payment at all, and
//    the guest meets no `no_price` refusal. The venue has no payment account either, which is the
//    point: nothing here can take money;
// 3. `free_not_allowed` stays gated on the guest-chosen free ask of D162's second door, so an
//    ordinary ask in this venue is never refused by the `free_requests_on` switch being off;
// 4. a free row keeps no address, because it opens no payment to send one from (D189 point 8a);
// 5. **a greeting is refused**, tied or on its own: it is priced from its own price (D169), a free
//    request has none, and the free option per greeting kind is off by default and unbuilt (D196 →
//    The lead's calls). The face offers none either, and this holds the command for the ask no
//    screen sends;
// 6. D193's per-guest cap is what limits a guest here.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readSongSettings } from './settings-read'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

const TITLES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf'] as const

describe.skipIf(!hasDatabase)('a venue with no price (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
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

  /**
   * What a guest's phone actually sends: no `free` flag at all, because nothing in the product
   * sends one (D162's second door is unbuilt). The handle hash rides along as the door always
   * passes it; a free request opens no payment, so nothing uses it.
   */
  const ask = (who: string, over: Record<string, unknown> = {}) =>
    run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        handleHash: handleOf(who),
        ...over,
      },
      guest(),
    )
  const askAccepted = async (who: string, over: Record<string, unknown> = {}) => {
    const result = await ask(who, over)
    expect(result.status, `${who}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }
  const refusedWith = async (who: string, over: Record<string, unknown> = {}) => {
    const result = await ask(who, over)
    expect(result.status, `${who}: ${JSON.stringify(result)}`).toBe('refused')
    return (result as { code: string }).code
  }
  const song = (title: string) => ({ songId: songs.get(title) })
  const requestRow = async (id: string) =>
    (
      await rows(
        // The money columns are bigints, which the driver hands back as strings: cast them, as
        // every other test of these rows does, so a zero reads as a number here.
        `select kind, is_free, amount_minor::int as amount_minor, currency, price_id,
                status, greeting_state
         from restro.song_requests where id = $1`,
        [id],
      )
    )[0]
  const supportRow = async (id: string) =>
    (
      await rows(
        `select is_free, amount_minor::int as amount_minor, greeting_minor::int as greeting_minor,
                payment_id, receipt_email
         from restro.song_supports where song_request_id = $1`,
        [id],
      )
    )[0]
  const paymentCount = async (id: string) =>
    (
      await rows('select count(*)::int as n from restro.payments where song_request_id = $1', [id])
    )[0]?.n

  beforeAll(async () => {
    world = await openServiceWorld('songs-no-price')
    ownerId = await world.addUser('owner')
    await setModules(world.app, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    // No payment account and no `song_prices.set`: this venue can take no money and never set a
    // price. That is the venue D196 describes.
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
        type: 'song_settings.set',
        requestsOn: true,
        tiedGreetingsOn: true,
        freeStandingGreetingsOn: true,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    // A set of one: the first request of the night goes to the DJ, every later one stays waiting,
    // which is what makes the per-guest cap observable.
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
  }, 180_000)

  afterAll(async () => {
    if (world !== undefined) await world.close()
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

  it('turned requests on with no price set, and wrote no price row', async () => {
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.requestsOn).toBe(true)
    // The switch D162's guard used to demand is still off: it is not what makes this venue work.
    expect(view.freeRequestsOn).toBe(false)
    expect(view.prices).toBeNull()
    const [log] = await rows(
      `select details from restro.log_entries
       where venue_id = $1 and kind = 'song_settings.changed' and to_state = 'settings'
       order by seq desc limit 1`,
      [world.venueId],
    )
    expect(log?.details).toMatchObject({ requestsOn: true })
  })

  it('takes a guest’s ask free, at no amount, with no price row and no payment', async () => {
    const details = await askAccepted('ada', song('Alpha'))
    expect(details).toMatchObject({ free: true, amountMinor: 0 })
    const id = details.songRequestId as string
    const [venue] = await rows('select currency from restro.venues where id = $1', [world.venueId])
    const request = await requestRow(id)
    expect(request).toMatchObject({
      kind: 'song',
      is_free: true,
      amount_minor: 0,
      // With no price row there is no currency of its own: the venue's own stands on the row.
      currency: venue?.currency,
      price_id: null,
      // The set was empty, so this one went straight to the DJ.
      status: 'with_dj',
    })
    const support = await supportRow(id)
    expect(support).toMatchObject({ is_free: true, amount_minor: 0, greeting_minor: 0 })
    expect(support?.payment_id).toBeNull()
    expect(await paymentCount(id)).toBe(0)
  })

  it('refuses nothing for want of a price, and keeps no address on the free row', async () => {
    const details = await askAccepted('ben', {
      ...song('Bravo'),
      receiptEmail: 'ben@example.com',
    })
    expect(details).toMatchObject({ free: true })
    const id = details.songRequestId as string
    expect(await requestRow(id)).toMatchObject({ is_free: true, status: 'waiting' })
    // A free request opens no provider payment, so it keeps no address at all (D189 point 8a).
    expect((await supportRow(id))?.receipt_email).toBeNull()
  })

  // A greeting is priced from its own price (D169) and a free request has none, so until each
  // greeting kind has its own free option — off by default and unbuilt (D196 → The lead's calls) —
  // the command refuses a greeting here instead of giving one away at nothing. No screen offers
  // one; these two hold the command itself, because no screen offering it is not the same thing as
  // it being impossible. **The free-greetings ticket replaces the guard with the venue's switch,
  // and these two tests with its own.**
  it('refuses a greeting riding on a free request: nothing decided to give one away', async () => {
    expect(
      await refusedWith('gil', { ...song('Charlie'), greetingText: 'Happy birthday, Mira' }),
    ).toBe('no_greeting_price')
    // The same ask without the words is the price-less venue's ordinary ask, and it is taken.
    await askAccepted('gil', song('Charlie'))
  })

  it('refuses a greeting sent on its own, for want of a price of its own', async () => {
    expect(await refusedWith('hana', { greetingText: 'Hello from table four' })).toBe(
      'no_greeting_price',
    )
  })

  it('still refuses the guest-chosen free ask while the venue’s switch is off (D162)', async () => {
    // The second door, which nothing in the product offers yet: asked for by name, it is refused by
    // name. The same ask without the flag is the price-less venue's ordinary ask, and it is taken.
    expect(await refusedWith('dana', { ...song('Delta'), free: true })).toBe('free_not_allowed')
    const details = await askAccepted('dana', song('Delta'))
    expect(details).toMatchObject({ free: true })
  })

  // `freeWaitingOf` counts a guest's waiting free requests of **every kind**: it filters on
  // freeness and status and not on `kind`, so a free-standing greeting would count against this
  // cap as a song does. That half cannot be reached from here any more — the guard above refuses a
  // free greeting outright, so no free greeting exists anywhere to count — which leaves the
  // counting rule with no test. **The free-greetings ticket must pin it as it opens that door**, or
  // a later `kind` filter would quietly let a guest send the DJ any number of greetings.
  it('caps one guest’s waiting free requests', async () => {
    const view = await readSongSettings(world.app, world.tenantId, world.venueId)
    expect(view.freeRequestsPerGuest).toBe(1)
    // Ada's one request is with the DJ, so it does not count: she may ask again.
    await askAccepted('ada', song('Echo'))
    // That one waits, so her next is refused — the cap #949 built, now on a path a guest can reach.
    expect(await refusedWith('ada', song('Foxtrot'))).toBe('free_limit_reached')
    // And it is the waiting one that does it: a third guest with nothing waiting is taken.
    await askAccepted('finn', song('Golf'))
  })
})
