// The nightly backup read of refunds (#503): when each venue's night is read, which provider
// payments it reads (one card, and each card of a group payment), and what the reading records.
// The Postgres part runs as the restro_app role; skipped without a database.

import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import {
  applyService,
  NIGHTLY_READ_AFTER_MS,
  nightlyReadDay,
  nightlyRefundReads,
  type ServiceCommand,
} from './index'

const SOFIA = 'Europe/Sofia'

describe('nightlyReadDay', () => {
  // The service day of 20 Nov ends at 07:00 Sofia on 21 Nov (05:00 UTC).
  const ended = new Date('2026-11-21T05:00:00Z')
  const after = (ms: number) => new Date(ended.getTime() + ms)

  it('is the night that ended, on the one hourly tick two to three hours after it', () => {
    expect(nightlyReadDay(after(NIGHTLY_READ_AFTER_MS), SOFIA, '07:00')).toBe('2026-11-20')
    expect(nightlyReadDay(after(NIGHTLY_READ_AFTER_MS + 59 * 60_000), SOFIA, '07:00')).toBe(
      '2026-11-20',
    )
  })

  it('is none before the two hours, from the third hour on, and during the night', () => {
    expect(nightlyReadDay(after(NIGHTLY_READ_AFTER_MS - 1), SOFIA, '07:00')).toBeNull()
    expect(nightlyReadDay(after(NIGHTLY_READ_AFTER_MS + 3_600_000), SOFIA, '07:00')).toBeNull()
    expect(nightlyReadDay(new Date('2026-11-20T23:00:00Z'), SOFIA, '07:00')).toBeNull()
  })

  it('follows the venue’s own day end and time zone', () => {
    // A day that ends at 05:00 Sofia (03:00 UTC) is read from 05:00 UTC.
    expect(nightlyReadDay(new Date('2026-11-21T05:30:00Z'), SOFIA, '05:00')).toBe('2026-11-20')
    expect(nightlyReadDay(new Date('2026-11-21T05:30:00Z'), 'UTC', '07:00')).toBeNull()
    expect(nightlyReadDay(new Date('2026-11-21T09:30:00Z'), 'UTC', '07:00')).toBe('2026-11-20')
  })
})

describe.skipIf(!hasDatabase)('the nightly read (as the restro_app role)', () => {
  const NIGHT = '2026-11-20'
  // 09:30 Sofia on 21 Nov: two and a half hours after the night of 20 Nov ended.
  const DUE = new Date('2026-11-21T07:30:00Z')
  let world: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('refund-nightly')
    await world.owner.query(
      `update restro.venues set timezone = $2, service_day_ends_at = '07:00' where id = $1`,
      [world.venueId, SOFIA],
    )
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
  })
  afterAll(async () => {
    await world?.close()
  })

  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `refund-nightly-${randomUUID()}`,
    via: 'worker',
  })
  const run = async (command: unknown) =>
    (await applyService(world.app, command as ServiceCommand, worker())).result

  /** A payment of `day` at table `table`; `shared` makes it a group payment with no ref of its own. */
  async function payment(options: {
    table: number
    day?: string
    state?: string
    shared?: number
  }): Promise<{ id: string; ref: string | null }> {
    const table = world.tables[options.table] as string
    const day = options.day ?? NIGHT
    const sitting = await world.openSitting(table, day)
    const id = newId('py')
    const ref = options.shared === undefined ? `simpay_${randomUUID().replaceAll('-', '')}` : null
    const state = options.state ?? 'captured'
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, shared_minor, receipt_number, fiscal_memory_number, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', $7, $8, 2000, 0, $9, 0, 'EUR', 'sim-pay',
               $10, $11, 'R-000503', 'FM-12345', now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        table,
        sitting,
        day,
        state,
        createHash('sha256').update(id).digest('hex'),
        state === 'captured' ? 2000 : null,
        ref,
        options.shared ?? null,
      ],
    )
    // A table holds one open sitting: the next payment at it opens its own.
    await world.owner.query(
      "update restro.sittings set ended_at = now(), end_reason = 'bill_closed' where id = $1",
      [sitting],
    )
    return { id, ref }
  }

  async function card(paymentId: string, state: 'captured' | 'held', index: number) {
    const hold = newId('ph')
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
          captured_minor, refunded_minor, currency, provider_kind, provider_payment_ref, settled_at,
          created_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 1000, 0, $7, 0, 'EUR', 'sim-pay', $8,
               case when $5::text = 'captured' then now() end,
               now() + make_interval(secs => $9), 'restro', 'system', 'test-seed')`,
      [
        hold,
        world.tenantId,
        world.venueId,
        paymentId,
        state,
        createHash('sha256').update(hold).digest('hex'),
        state === 'captured' ? 1000 : null,
        ref,
        index,
      ],
    )
    return { id: hold, ref }
  }

  /** A booking of the night whose prepayment was taken: a captured payment with no table. */
  async function capturedPrepayment(): Promise<{ id: string; ref: string }> {
    const booking = newId('rv')
    await world.owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, $4::date, $4::date + time '20:00', 'booking', 'reserved', 4, 'Maria',
               'restro', 'system', 'test-seed')`,
      [booking, world.tenantId, world.venueId, NIGHT],
    )
    const id = newId('py')
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 3000, 0, 3000, 0, 'EUR',
               'sim-pay', $7, now(), 'guest', 'guest', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        booking,
        NIGHT,
        createHash('sha256').update(id).digest('hex'),
        ref,
      ],
    )
    return { id, ref }
  }

  const refundedAlerts = async (paymentId: string) =>
    (
      await world.owner.query<{ details: Record<string, unknown> }>(
        `select details from restro.alerts where venue_id = $1 and kind = 'payment_refunded'
           and subject_id = $2`,
        [world.venueId, paymentId],
      )
    ).rows

  it('reads each captured payment of the night, each captured card of a group payment, and a prepayment', async () => {
    const single = await payment({ table: 0 })
    const group = await payment({ table: 1, shared: 2000 })
    const first = await card(group.id, 'captured', 0)
    const second = await card(group.id, 'captured', 1)
    await card(group.id, 'held', 2)
    // A booking's prepayment taken is read on its booking's night (#584).
    const prepayment = await capturedPrepayment()
    // Not read: a payment not captured, and one of another night.
    await payment({ table: 2, state: 'released' })
    await payment({ table: 3, day: '2026-11-19' })

    const reads = (await nightlyRefundReads(world.app, DUE)).filter(
      (read) => read.venueId === world.venueId,
    )
    expect(
      reads.map((read) => [read.paymentId, read.holdId, read.providerPaymentRef]).sort(),
    ).toEqual(
      [
        [single.id, null, single.ref],
        [group.id, first.id, first.ref],
        [group.id, second.id, second.ref],
        [prepayment.id, null, prepayment.ref],
      ].sort(),
    )
    for (const read of reads) {
      expect(read).toMatchObject({ tenantId: world.tenantId, serviceDate: NIGHT })
      expect(read.accountRef).toMatch(/^simacct_/)
    }
    // An hour later the venue is not due again.
    const later = await nightlyRefundReads(world.app, new Date(DUE.getTime() + 3_600_000))
    expect(later.filter((read) => read.venueId === world.venueId)).toHaveLength(0)
  })

  it('records a refund no notice told of, and the owners’ push says the nightly check found it', async () => {
    const single = await payment({ table: 0 })
    const result = await run({
      type: 'payment.observe',
      paymentId: single.id,
      providerKind: 'sim-pay',
      providerPaymentRef: single.ref,
      capturedMinor: 2000,
      refunds: [{ ref: 're_dashboard', amountMinor: 400, failed: false, pending: false }],
      dispute: null,
      disputeDueAt: null,
      check: 'nightly',
    })
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    const [alert, ...more] = await refundedAlerts(single.id)
    expect(more).toHaveLength(0)
    expect(alert?.details).toMatchObject({
      outsideRestro: true,
      amountMinor: 400,
      currency: 'EUR',
      found: 'nightly',
    })
  })

  it('reads a card of a group payment on its own, and a second read changes nothing', async () => {
    const group = await payment({ table: 1, shared: 2000 })
    const one = await card(group.id, 'captured', 0)
    await card(group.id, 'captured', 1)
    const reading = {
      type: 'payment.observe',
      paymentId: group.id,
      providerKind: 'sim-pay',
      providerPaymentRef: one.ref,
      capturedMinor: 1000,
      refunds: [{ ref: 're_card', amountMinor: 250, failed: false, pending: false }],
      dispute: null,
      disputeDueAt: null,
      check: 'nightly',
    }
    expect(await run(reading)).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await run(reading)).toMatchObject({ status: 'accepted', details: { changed: false } })
    const alerts = await refundedAlerts(group.id)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.details).toMatchObject({ amountMinor: 250, found: 'nightly' })
    const rows = await world.owner.query<{ hold_id: string | null }>(
      'select hold_id from restro.payment_refunds where payment_id = $1',
      [group.id],
    )
    expect(rows.rows).toEqual([{ hold_id: one.id }])
  })

  /** What the nightly read at DUE takes of these payments, as payment and card. */
  const readAtDue = async (...ids: string[]) =>
    (await nightlyRefundReads(world.app, DUE))
      .filter((read) => ids.includes(read.paymentId))
      .map((read) => [read.paymentId, read.holdId, read.serviceDate])
  /** A dashboard refund the provider held and its complete list then no longer showed. */
  async function notKnown(paymentId: string, ref: string | null, capturedMinor: number) {
    const reading = (refunds: readonly object[]) =>
      run({
        type: 'payment.observe',
        paymentId,
        providerKind: 'sim-pay',
        providerPaymentRef: ref,
        capturedMinor,
        refunds,
        dispute: null,
        disputeDueAt: null,
        check: 'nightly',
      })
    const held = { ref: `re_${randomUUID()}`, amountMinor: 250, failed: false, pending: true }
    expect(await reading([held])).toMatchObject({ status: 'accepted' })
    const row = await world.owner.query<{ id: string }>(
      'select id from restro.payment_refunds where payment_id = $1',
      [paymentId],
    )
    const refundId = row.rows[0]?.id ?? ''
    expect(await run({ type: 'payment.refund_held', refundId, listed: false })).toMatchObject({
      details: { changed: true },
    })
    return { refundId, reading, held }
  }

  it('reads an earlier night’s payment again while a refund of it is not known, for 60 days', async () => {
    const earlier = '2026-11-02'
    const single = await payment({ table: 0, day: earlier })
    const ordinary = await payment({ table: 2, day: earlier })
    const group = await payment({ table: 1, day: earlier, shared: 2000 })
    const one = await card(group.id, 'captured', 0)
    await card(group.id, 'captured', 1)
    const ids = [single.id, ordinary.id, group.id]
    expect(await readAtDue(...ids)).toEqual([])
    const { refundId } = await notKnown(single.id, single.ref, 2000)
    const ofCard = await notKnown(group.id, one.ref, 1000)
    expect(await readAtDue(...ids)).toEqual([
      [single.id, null, earlier],
      [group.id, one.id, earlier],
    ])

    const endedDaysAgo = (days: number) =>
      world.owner.query(
        `update restro.payment_refunds set pending_at = $2::timestamptz - interval '1 hour',
           unknown_at = $2::timestamptz where id = $1`,
        [refundId, new Date(DUE.getTime() - days * 86_400_000)],
      )
    await endedDaysAgo(59)
    expect(await readAtDue(single.id)).toHaveLength(1)
    await endedDaysAgo(61)
    expect(await readAtDue(single.id)).toEqual([])

    // The provider's word ends it.
    await ofCard.reading([{ ...ofCard.held, pending: false }])
    expect(await readAtDue(group.id)).toEqual([])
  })

  it('reads the night itself before earlier nights, so the limit never leaves it out', async () => {
    const earlier = await payment({ table: 0, day: '2026-11-02' })
    await notKnown(earlier.id, earlier.ref, 2000)
    const tonight = await payment({ table: 0 })
    expect((await readAtDue(earlier.id, tonight.id)).map(([id]) => id)).toEqual([
      tonight.id,
      earlier.id,
    ])
  })

  it('reads it no more once Restro is removed from the account', async () => {
    const single = await payment({ table: 0, day: '2026-11-03' })
    await notKnown(single.id, single.ref, 2000)
    expect(await readAtDue(single.id)).toHaveLength(1)
    const account = (state: string, checks: object) =>
      world.owner.query(
        'update restro.payment_accounts set state = $2, checks = $3::jsonb where venue_id = $1',
        [world.venueId, state, JSON.stringify(checks)],
      )
    await account('lost_access', { lostReason: 'access_removed' })
    try {
      expect(await readAtDue(single.id)).toEqual([])
    } finally {
      await account('connected', {})
    }
  })
})
