// A provider's notice on a captured song request's payment (#796): its dispute and its refunds are
// recorded by `payment.observe` as a prepayment's are, with the same alerts, which name the song
// request and never a table. Before #796 the reading was refused `payment_missing` and the worker
// dropped the notice. The night's money report then lists the payment, its refund and its dispute
// on the request's night, named by the song and never by a table or a guest (#796, half 1). A song
// payment has no POS bill and no receipt, so its refund makes no storno to-do and "Storno done" on
// it is refused (#869).
import { createHash, randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, openOwnerPool } from '../../apply/test-database'
import { newId } from '../../ids'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { seenNow } from '../../testing/song-seen'
import { applyService } from '../apply-service'
import type { ServiceContext } from '../context'
import { readNightPayments } from '../night-payments'
import { refundsFailed, refundsToDo } from '../payment-todos'

const sessionOf = (name: string) => createHash('sha256').update(`session-${name}`).digest('hex')
const handleOf = (name: string) =>
  createHash('sha256').update(`handle-${name}-${randomUUID()}`).digest('hex')

describe.skipIf(!hasDatabase)("a provider's notice on a captured song request's payment", () => {
  let world: ServiceWorld
  let ownerId: string
  const songIds: string[] = []

  const requestOf = new Map<string, string>()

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
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
    via: 'provider',
  })
  const accepted = async (command: Record<string, unknown>, context: ServiceContext) => {
    const result = (await applyService(world.app, await seenNow(world, command), context)).result
    expect(result.status, `${String(command.type)}: ${JSON.stringify(result)}`).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details
  }

  /** A song payment, seeded as captured the way the capture would leave it. */
  async function capturedSongPayment(): Promise<{ id: string; ref: string }> {
    const songId = newId('sg')
    songIds.push(songId)
    await world.owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Alpha', 'A Band', 'restro', 'system', 'test-seed')`,
      [songId, `ref-${songId}`],
    )
    const details = await accepted(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: sessionOf(songId),
        songId,
        handleHash: handleOf(songId),
      },
      guest(),
    )
    const requestId = details.songRequestId as string
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    const updated = await world.owner.query(
      `update restro.payments
          set state = 'captured', captured_minor = amount_minor, provider_kind = 'sim-pay',
              provider_payment_ref = $2, settled_at = now()
        where song_request_id = $1 and kind = 'song_request'
        returning id, amount_minor`,
      [requestId, ref],
    )
    const row = updated.rows[0] as { id: string; amount_minor: string } | undefined
    if (row === undefined) throw new Error('no song payment was made by the ask')
    expect(Number(row.amount_minor)).toBe(500)
    requestOf.set(row.id, requestId)
    return { id: row.id, ref }
  }

  const observe = (
    target: { id: string; ref: string },
    reading: {
      refunds: { ref: string; amountMinor: number; failed: boolean; pending: boolean }[] | null
      dispute: 'open' | null
      disputeDueAt?: string
    },
  ) => ({
    type: 'payment.observe',
    paymentId: target.id,
    providerKind: 'sim-pay',
    providerPaymentRef: target.ref,
    capturedMinor: 500,
    ...reading,
  })

  beforeAll(async () => {
    world = await openServiceWorld('songs-observe-796')
    ownerId = await world.addUser('owner')
    await world.switchSongRequestsOn()
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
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
      },
      person(ownerId),
    )
    await accepted({ type: 'songs.open_door' }, person(ownerId))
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

  const paymentRow = async (id: string) =>
    (
      await world.owner.query(
        `select dispute, dispute_opened_at, dispute_due_at, refunded_minor
           from restro.payments where id = $1`,
        [id],
      )
    ).rows[0] as {
      dispute: string | null
      dispute_opened_at: Date | null
      dispute_due_at: Date | null
      refunded_minor: string
    }
  const alertsOf = async (id: string, kind: string) =>
    (
      await world.owner.query(
        `select details, done_at from restro.alerts where subject_id = $1 and kind = $2`,
        [id, kind],
      )
    ).rows as { details: Record<string, unknown>; done_at: Date | null }[]

  it('records a dispute, alerts the venue once naming the request, and logs it', async () => {
    const target = await capturedSongPayment()
    const reading = observe(target, {
      refunds: null,
      dispute: 'open',
      disputeDueAt: '2026-12-20T12:00:00.000Z',
    })
    expect(await accepted(reading, worker())).toMatchObject({ changed: true, dispute: 'open' })
    const row = await paymentRow(target.id)
    expect(row.dispute).toBe('open')
    expect(row.dispute_opened_at).not.toBeNull()
    expect(row.dispute_due_at?.toISOString()).toBe('2026-12-20T12:00:00.000Z')

    const raised = await alertsOf(target.id, 'payment_disputed')
    expect(raised).toHaveLength(1)
    expect(raised[0]?.details).toMatchObject({
      paymentId: target.id,
      tableId: null,
      songRequestId: requestOf.get(target.id),
    })
    expect(raised[0]?.details).not.toHaveProperty('reservationId')

    const logged = (
      await world.owner.query(
        `select song_request_id, table_id, to_state from restro.log_entries
          where payment_id = $1 and kind = 'payment.dispute'`,
        [target.id],
      )
    ).rows
    expect(logged).toEqual([
      { song_request_id: requestOf.get(target.id), table_id: null, to_state: 'open' },
    ])

    // The same reading again changes nothing and raises nothing more.
    expect(await accepted(reading, worker())).toMatchObject({ changed: false })
    expect(await alertsOf(target.id, 'payment_disputed')).toHaveLength(1)
  })

  it('records a refund the venue made in its dashboard, with its alert naming the request', async () => {
    const target = await capturedSongPayment()
    const reading = observe(target, {
      refunds: [{ ref: 're_796_song', amountMinor: 200, failed: false, pending: false }],
      dispute: null,
    })
    expect(await accepted(reading, worker())).toMatchObject({
      changed: true,
      refundedMinor: 200,
      refundsAdded: 1,
    })
    expect((await paymentRow(target.id)).refunded_minor).toBe('200')
    const refunds = (
      await world.owner.query(
        `select amount_minor from restro.payment_refunds where payment_id = $1`,
        [target.id],
      )
    ).rows
    expect(refunds).toEqual([{ amount_minor: '200' }])
    const raised = await alertsOf(target.id, 'payment_refunded')
    expect(raised).toHaveLength(1)
    expect(raised[0]?.details).toMatchObject({
      paymentId: target.id,
      tableId: null,
      songRequestId: requestOf.get(target.id),
      outsideRestro: true,
    })
    expect(await accepted(reading, worker())).toMatchObject({ changed: false })
  })

  it("lists the payment, its refund and its dispute in its night's report, named by the song", async () => {
    const target = await capturedSongPayment()
    await accepted(
      observe(target, {
        refunds: [{ ref: 're_796_night', amountMinor: 150, failed: false, pending: false }],
        dispute: 'open',
        disputeDueAt: '2026-12-21T12:00:00.000Z',
      }),
      worker(),
    )
    const [{ service_date: day }] = (
      await world.owner.query(
        `select to_char(service_date, 'YYYY-MM-DD') as service_date from restro.payments where id = $1`,
        [target.id],
      )
    ).rows as [{ service_date: string }]
    const result = await readNightPayments(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
      day,
    })
    if (!result.ok) throw new Error(`the night did not read: ${result.code}`)
    const night = result.payments
    const song = {
      songRequestId: requestOf.get(target.id),
      greeting: false,
      title: 'Alpha',
      artist: 'A Band',
    }

    // The night's song payments: this one, by its song, with its refund and dispute.
    expect(night.songPayments.find((row) => row.id === target.id)).toMatchObject({
      song,
      amountMinor: 500,
      refundedMinor: 150,
      dispute: 'open',
    })
    // A song payment is not one of the night's table payments.
    expect(night.rows.some((row) => row.id === target.id)).toBe(false)

    const refund = night.money?.refunds.find((row) => row.paymentId === target.id)
    expect(refund).toMatchObject({
      song,
      booking: null,
      table: '',
      amountMinor: 150,
      earlier: false,
    })
    const dispute = night.money?.disputes.rows.find((row) => row.paymentId === target.id)
    expect(dispute).toMatchObject({ song, booking: null, table: '', state: 'open' })
    expect(dispute?.dueAt?.toISOString()).toBe('2026-12-21T12:00:00.000Z')

    // Every open dispute at the venue is counted, a song payment's included.
    const [{ n }] = (
      await world.owner.query(
        `select count(*)::int as n from restro.payments where venue_id = $1 and dispute = 'open'`,
        [world.venueId],
      )
    ).rows as [{ n: number }]
    expect(n).toBeGreaterThan(0)
    expect(night.money?.disputes.openCount).toBe(n)

    // Its refund has no storno to wait for (#869): none is listed, on the row or in "To fix".
    expect(refund?.storno).toBeNull()
    expect(night.stornoFix.some((row) => row.paymentId === target.id)).toBe(false)
  })

  it('makes no storno to-do for its refund, and refuses "Storno done" on it (#869)', async () => {
    const target = await capturedSongPayment()
    await accepted(
      observe(target, {
        refunds: [{ ref: 're_869_song', amountMinor: 100, failed: false, pending: false }],
        dispute: null,
      }),
      worker(),
    )
    const [refund] = (
      await world.owner.query(`select id from restro.payment_refunds where payment_id = $1`, [
        target.id,
      ])
    ).rows as [{ id: string }]
    const todos = await withTenant(world.app, world.tenantId, (tx) =>
      refundsToDo(tx, world.venueId),
    )
    expect(todos.some((todo) => todo.paymentId === target.id)).toBe(false)

    const answer = (
      await applyService(
        world.app,
        { type: 'payment.storno_done', refundId: refund.id },
        person(ownerId),
      )
    ).result
    expect(answer).toMatchObject({ status: 'refused', code: 'invalid_command' })
    const [row] = (
      await world.owner.query(`select storno_at from restro.payment_refunds where id = $1`, [
        refund.id,
      ])
    ).rows as [{ storno_at: Date | null }]
    expect(row.storno_at).toBeNull()
    // The refund's own alert and its Log entry stay as they were.
    expect(await alertsOf(target.id, 'payment_refunded')).toHaveLength(1)
  })

  // No refund of Restro's own exists for a song today; the row and its command must still say no.
  it('keeps a refund a person said wasn’t made off Tonight, and refuses "Got it" on it (#1290)', async () => {
    const target = await capturedSongPayment()
    const refundId = newId('rf')
    await world.owner.query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, seen_at,
          service_date, unknown_at, answer, answered_at, answered_by, failed_at, source, actor, job_id)
       select $1, tenant_id, venue_id, id, 'line', 1, 100, now(), service_date, now(),
              'not_refunded', now(), 'user:' || $3, now(), 'restro', 'system', 'test-seed'
         from restro.payments where id = $2`,
      [refundId, target.id, ownerId],
    )
    const failed = await withTenant(world.app, world.tenantId, (tx) =>
      refundsFailed(tx, world.venueId, new Date(Date.now() - 86_400_000)),
    )
    expect(failed.some((row) => row.refundId === refundId)).toBe(false)
    const { result } = await applyService(
      world.app,
      { type: 'payment.refund_failed_seen', refundId },
      person(ownerId),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'invalid_command' })
  })

  it('refuses a reading for another amount, and changes nothing', async () => {
    const target = await capturedSongPayment()
    const result = (
      await applyService(
        world.app,
        { ...observe(target, { refunds: null, dispute: 'open' }), capturedMinor: 900 },
        worker(),
      )
    ).result
    expect(result).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
    expect((await paymentRow(target.id)).dispute).toBeNull()
  })
})
