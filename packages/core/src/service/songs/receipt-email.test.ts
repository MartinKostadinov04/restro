// The address a guest leaves for the provider's own payment confirmation, on a real Postgres (#883;
// D189 points 1, 2, 8a and 8b).
//
// The address is stored at all for one reason and one only (D189 point 8a): **the guest's tap does
// not create the hold**, the worker does, from the `priced` step, so something must carry the
// address from his phone to that call. It is kept on `song_supports` and nowhere else — that table
// exists only for song requests, so no bill payment, shared bill or booking's prepayment can carry
// one, and D125 §3.7 stays true for them by construction rather than by a test someone may delete.
//
// What this file proves, in the order it matters:
//
//   1. an address given reaches the `song_supports` row, and one not given leaves the column null;
//   2. an address that is not one is refused by the command, not stored unchecked;
//   3. a free request keeps none (it opens no payment, so there is nothing to confirm);
//   4. **the hold's end clears it**, whichever way the hold ends — the capture and the release
//      both (D189 point 8b);
//   5. the night's sweep clears whatever ended some other way;
//   6. it never shows: not in the Log, not in the queue, not in the guest's own reading;
//   7. provenance is written on the clearing update as on every other service write (rule 2).
//
// Skipped without a database (`DATABASE_URL_OWNER`), as every integration test of this folder is.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { setModules } from '../../apply/modules'
import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readGuestSongs } from './guest'
import { MARK_UNDO_MS } from './rows'

const ADDRESS = 'guest.unique.address@example.com'
const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

describe.skipIf(!hasDatabase)("a guest's email on a song request (as the restro_app role)", () => {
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

  /** A new request by this guest, with an address, without one, or free. */
  async function ask(
    who: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ readonly requestId: string; readonly paymentId: string | null }> {
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(who),
        songId: await freshSong(),
        ...(extra.free === true ? {} : { handleHash: handleOf(who) }),
        ...extra,
      },
      guest(),
    )
    const requestId = details.songRequestId as string
    const [row] = await rows(
      `select payment_id from restro.song_supports
        where song_request_id = $1 and guest_session_hash = $2`,
      [requestId, sessionOf(who)],
    )
    return { requestId, paymentId: (row?.payment_id as string | null) ?? null }
  }

  const addressOf = async (who: string, requestId: string) => {
    const [row] = await rows(
      `select receipt_email, source, actor, job_id from restro.song_supports
        where song_request_id = $1 and guest_session_hash = $2`,
      [requestId, sessionOf(who)],
    )
    return row as { receipt_email: string | null; source: string; actor: string; job_id: string }
  }

  /** This guest's hold standing at the provider: the state a capture or a release starts from. */
  async function held(paymentId: string | null) {
    expect(paymentId).not.toBeNull()
    await world.owner.query(
      `update restro.payments set state = 'held', provider_payment_ref = $2 where id = $1`,
      [paymentId, `sim_${randomUUID().replaceAll('-', '')}`],
    )
    const [row] = await rows(
      'select amount_minor::int as amount from restro.payments where id = $1',
      [paymentId],
    )
    return (row?.amount as number) ?? 0
  }

  /** The DJ's play-mark, old enough that the undo window has passed. */
  async function markedPlayed(requestId: string) {
    const ago = new Date(Date.now() - MARK_UNDO_MS - 60_000).toISOString()
    await world.owner.query(
      `update restro.song_requests
          set status = 'played', settled_at = now(), marked_at = $2, marked_by = $3
        where id = $1`,
      [requestId, ago, `user:${djId}`],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('songs-receipt-email')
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
    await accepted(
      {
        type: 'song_prices.set',
        requestMinor: 500,
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      },
      person(ownerId),
    )
    await accepted(
      {
        type: 'song_settings.set',
        requestsOn: true,
        tiedGreetingsOn: true,
        freeStandingGreetingsOn: true,
        freeRequestsOn: true,
        releaseMinutes: 90,
        sameSongMinutes: 0,
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
    const [opened] = await rows('select service_date::text as day from restro.song_nights')
    night = opened?.day as string
    await accepted({ type: 'songs.set_awaiting_size', awaitingSetSize: 1 }, person(ownerId))
    // One request parks in a set of one, so every request below stays `waiting`.
    await ask('park')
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

  it('keeps the address the guest left, with its provenance, and nothing where he left none', async () => {
    const withOne = await ask('given', { receiptEmail: ADDRESS })
    const stored = await addressOf('given', withOne.requestId)
    expect(stored.receipt_email).toBe(ADDRESS)
    // Rule 2 (D122 §9): service data carries its source, actor and job.
    expect(stored.source).toBe('guest')
    expect(stored.actor).toBe('guest')
    expect(stored.job_id).not.toBe('')

    const without = await ask('none')
    expect((await addressOf('none', without.requestId)).receipt_email).toBeNull()
  })

  it('takes the address when asking for it too on somebody else’s request', async () => {
    const asked = await ask('asker')
    await accepted(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash: sessionOf('supporter'),
        songRequestId: asked.requestId,
        handleHash: handleOf('supporter'),
        receiptEmail: 'supporter@example.com',
      },
      guest(),
    )
    expect((await addressOf('supporter', asked.requestId)).receipt_email).toBe(
      'supporter@example.com',
    )
    // The asker's own row is untouched by the guest's address.
    expect((await addressOf('asker', asked.requestId)).receipt_email).toBeNull()
  })

  it('refuses something that is not an address rather than storing it', async () => {
    const result = await run(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf('bad'),
        songId: await freshSong(),
        handleHash: handleOf('bad'),
        receiptEmail: 'not an address',
      },
      guest(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'invalid_command' })
    const stored = await rows('select 1 from restro.song_supports where guest_session_hash = $1', [
      sessionOf('bad'),
    ])
    expect(stored).toHaveLength(0)
  })

  it('keeps none on a free request, which opens no payment and has nothing to confirm', async () => {
    const free = await ask('free', { free: true, receiptEmail: ADDRESS })
    expect(free.paymentId).toBeNull()
    expect((await addressOf('free', free.requestId)).receipt_email).toBeNull()
  })

  it('clears it when the hold is taken (D189 point 8b)', async () => {
    const taken = await ask('captured', { receiptEmail: ADDRESS })
    const amount = await held(taken.paymentId)
    await markedPlayed(taken.requestId)
    await accepted(
      { type: 'songs.capture_hold', paymentId: taken.paymentId, capturedMinor: amount },
      worker(),
    )
    const after = await addressOf('captured', taken.requestId)
    expect(after.receipt_email).toBeNull()
    // The clearing is a service write like any other, so it carries the worker's provenance.
    expect(after.source).toBe('worker')
    expect(after.actor).toBe('system')
    const [payment] = await rows('select state from restro.payments where id = $1', [
      taken.paymentId,
    ])
    expect(payment?.state).toBe('captured')
  })

  it('clears it when the hold is let go, as a release takes no money at all', async () => {
    const released = await ask('released', { receiptEmail: ADDRESS })
    await held(released.paymentId)
    await accepted(
      {
        type: 'songs.release_hold',
        paymentId: released.paymentId,
        reason: 'not_played_in_time',
      },
      worker(),
    )
    expect((await addressOf('released', released.requestId)).receipt_email).toBeNull()
  })

  it('never shows the address: not in the Log, not in the queue file, not in his own reading', async () => {
    const shown = await ask('shown', { receiptEmail: ADDRESS })
    await held(shown.paymentId)
    const everything = JSON.stringify([
      await rows('select * from restro.log_entries where venue_id = $1', [world.venueId]),
      await rows('select * from restro.job_runs'),
      await readGuestSongs(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        sessionHash: sessionOf('shown'),
      }),
    ])
    expect(everything).not.toContain(ADDRESS)
    expect(everything).not.toContain('guest.unique.address')
    // It is on the `song_supports` row and nowhere else in the database.
    const elsewhere = await rows(
      `select table_name, column_name from information_schema.columns
        where table_schema = 'restro' and column_name = 'receipt_email'
        order by table_name`,
    )
    expect(elsewhere.map((row) => row.table_name)).toEqual(['payments', 'song_supports'])
  })

  // The night's sweep closes the door, so this runs last.
  it('clears an address on a `song_supports` row of the night whose hold ended some other way', async () => {
    const swept = await ask('swept', { receiptEmail: ADDRESS })
    await held(swept.paymentId)
    // Ended without either of the two settling commands: the row the sweep is the backstop for.
    await world.owner.query(
      `update restro.song_requests set status = 'played', settled_at = now(), marked_at = now(),
              marked_by = $2
        where id = $1`,
      [swept.requestId, `user:${djId}`],
    )
    expect((await addressOf('swept', swept.requestId)).receipt_email).toBe(ADDRESS)

    await accepted({ type: 'song_night.sweep', serviceDate: night }, worker())
    expect((await addressOf('swept', swept.requestId)).receipt_email).toBeNull()
    const left = await rows(
      `select count(*)::int as n from restro.song_supports
        where venue_id = $1 and receipt_email is not null`,
      [world.venueId],
    )
    expect(left[0]?.n).toBe(0)
  })
})
