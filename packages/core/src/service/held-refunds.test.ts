// A refund the provider took and still holds (#1398), on a real Postgres as the restro_app role:
// while it is held nobody is told it was made, and no money can be given back twice; then it is made,
// or it fails. Restro's own refund and one made on the provider's own page, the order readings come
// in, rows the app before this change wrote, the alert after a day and the hourly reading. Every
// state is written by the real commands, from the provider's reading, except where a test says whose
// row it starts from. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { quietReceivers } from './alert-rules'
import type { ServiceActor, ServiceContext } from './context'
import {
  applyService,
  heldRefundReads,
  nightlyRefundReads,
  pendingRefunds,
  readNightPayments,
  readPaymentDetail,
  readTonight,
  type ServiceCommand,
} from './index'
import { refundKey } from './refund-steps'

describe.skipIf(!hasDatabase)('refunds the provider still holds (as the restro_app role)', () => {
  let world: ServiceWorld
  let annId: string
  let milaId: string

  /** A staff member with these rights and a name of their own (every seeded one is "Waiter"). */
  async function person(name: string, permissions: readonly string[]): Promise<string> {
    const userId = await world.addUser('member')
    const memberId = await world.addStaff(permissions, userId)
    await world.owner.query('update restro.staff_members set display_name = $2 where id = $1', [
      memberId,
      name,
    ])
    return userId
  }

  beforeAll(async () => {
    world = await openServiceWorld('held-refunds')
    annId = await person('Ann', ['alerts.answer'])
    milaId = await person('Mila', ['night.view_full', 'log.view', 'money.follow_up'])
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
  beforeEach(() => connected())

  /** Restro has its access to the venue's payment account. */
  const connected = () =>
    world.owner.query(
      `update restro.payment_accounts set state = 'connected', checks = '{}' where venue_id = $1`,
      [world.venueId],
    )
  /** Restro was removed from the account, and that is recorded (D214). */
  const removed = (reason = 'access_removed') =>
    world.owner.query(
      `update restro.payment_accounts set state = 'lost_access', checks = $2::jsonb where venue_id = $1`,
      [world.venueId, JSON.stringify({ lostReason: reason })],
    )

  const user = (userId: string): ServiceActor => ({ kind: 'user', userId, sessionId: 'session-1' })
  const context = (actor: ServiceActor, origin: ServiceContext['origin'] = 'staff') =>
    ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin,
      actor,
      jobId: `held-refunds-${randomUUID()}`,
      via: origin === 'staff' ? 'tonight' : 'worker',
    }) as ServiceContext
  const run = async (command: unknown, ctx: ServiceContext) =>
    (await applyService(world.app, command as ServiceCommand, ctx)).result
  const by = (userId: string) => context(user(userId))
  const worker = () => context({ kind: 'system' }, 'worker')

  const tap = (paymentId: string, position = 1) =>
    run({ type: 'payment.refund_line', paymentId, position }, by(annId))
  const storno = (refundId: string) => run({ type: 'payment.storno_done', refundId }, by(milaId))
  const noReceipt = (refundId: string) => run({ type: 'payment.no_receipt', refundId }, by(milaId))
  const refundIdOf = (result: unknown) =>
    (result as { details: { refundId: string } }).details.refundId

  // The refund job's own steps, as `runPaymentRefunds` records them.
  const step = (refundId: string, outcome: string, more: Record<string, unknown> = {}) =>
    run(
      {
        type: 'payment.refund_sent',
        refundId,
        outcome,
        idempotencyKey: refundId,
        ...more,
      },
      worker(),
    )
  const begun = (refundId: string, call = 0) =>
    step(refundId, 'attempting', { idempotencyKey: refundKey(refundId, call) })
  const sent = (refundId: string, ref: string) => step(refundId, 'sent', { providerRefundRef: ref })

  interface Paid {
    readonly id: string
    readonly ref: string
    readonly capturedMinor: number
  }
  const observe = (
    paid: Paid,
    refunds: readonly {
      ref: string
      amountMinor: number
      rf?: string
      failed?: boolean
      pending?: boolean
    }[],
  ) =>
    run(
      {
        type: 'payment.observe',
        paymentId: paid.id,
        providerKind: 'sim-pay',
        providerPaymentRef: paid.ref,
        capturedMinor: paid.capturedMinor,
        refunds: refunds.map((refund) => ({
          ref: refund.ref,
          amountMinor: refund.amountMinor,
          failed: refund.failed ?? false,
          pending: refund.pending ?? false,
          ...(refund.rf === undefined ? {} : { restroRefundId: refund.rf }),
        })),
        dispute: null,
        disputeDueAt: null,
      },
      worker(),
    )

  async function sittingOf(table: string) {
    const open = await world.owner.query<{ id: string; day: string }>(
      'select id, service_date::text as day from restro.sittings where table_id = $1 and ended_at is null',
      [table],
    )
    const found =
      open.rows[0] ??
      (
        await world.owner.query<{ id: string; day: string }>(
          'select id, service_date::text as day from restro.sittings where id = $1',
          [await world.openSitting(table)],
        )
      ).rows[0]
    if (found === undefined) throw new Error('no sitting')
    return { ...found, table }
  }
  let nextTable = 0
  const someTable = () => world.tables[nextTable++ % world.tables.length] as string

  /**
   * A payment of 22.00 at a table: line 1 for 12.00, line 2 for 10.00. Captured with its receipt, or
   * charged while the till never answered the close (`unconfirmed`), with no receipt known.
   */
  async function paid(state: 'captured' | 'unconfirmed' = 'captured'): Promise<Paid> {
    const s = await sittingOf(someTable())
    const id = newId('py')
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    const done = state === 'captured'
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, captured_minor, refunded_minor, currency,
          provider_kind, provider_payment_ref, receipt_number, fiscal_memory_number, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', $9, $10, $7, 2200, 0, $11, 0, 'EUR',
               'sim-pay', $8, $12, $13, now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        s.table,
        s.id,
        s.day,
        createHash('sha256').update(id).digest('hex'),
        ref,
        state,
        done ? null : 'close_unknown',
        2_200,
        done ? 'R-001290' : null,
        done ? 'FM-12345' : null,
      ],
    )
    for (const [index, closed] of [1_200, 1_000].entries()) {
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $8, $9, $10, 'restro', 'system', 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          id,
          s.table,
          index + 1,
          closed,
          `Line ${index + 1}`,
          done ? closed : null,
          done ? '1' : null,
          !done,
        ],
      )
    }
    return { id, ref, capturedMinor: 2_200 }
  }

  interface Row {
    id: string
    failed_at: Date | null
    confirmed_at: Date | null
    pending_at: Date | null
    unknown_at: Date | null
    provider_refund_ref: string | null
    answer: string | null
    answered_by: string | null
    storno_at: Date | null
    no_receipt_at: Date | null
    amount_minor: string
  }
  const rowsOf = async (paymentId: string) =>
    (
      await world.owner.query<Row>(
        `select id, failed_at, confirmed_at, pending_at, unknown_at, provider_refund_ref, answer, answered_by,
                storno_at, no_receipt_at, amount_minor
           from restro.payment_refunds where payment_id = $1 order by seen_at, created_at, id`,
        [paymentId],
      )
    ).rows
  const rowOf = async (paymentId: string, refundId: string) => {
    const row = (await rowsOf(paymentId)).find((one) => one.id === refundId)
    if (row === undefined) throw new Error('no such refund')
    return row
  }
  const refundedMinor = async (paymentId: string) =>
    Number(
      (
        await world.owner.query<{ refunded_minor: string }>(
          'select refunded_minor from restro.payments where id = $1',
          [paymentId],
        )
      ).rows[0]?.refunded_minor,
    )
  const logOf = async (paymentId: string, kind: string) =>
    (
      await world.owner.query<{ to_state: string | null; actor: string; details: unknown }>(
        `select to_state, actor, details from restro.log_entries
          where payment_id = $1 and kind = $2 order by seq`,
        [paymentId, kind],
      )
    ).rows

  const reader = () => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    actor: user(milaId),
  })

  const alertsOf = async (paymentId: string, kind = 'payment_refunded') =>
    (
      await world.owner.query<{
        id: string
        kind: string
        done_at: Date | null
        details: Record<string, unknown>
      }>(
        `select id, kind, done_at, details from restro.alerts
          where subject_id = $1 and kind = $2 order by raised_at, id`,
        [paymentId, kind],
      )
    ).rows
  const openAlerts = async (paymentId: string, kind?: string) =>
    (await alertsOf(paymentId, kind)).filter((alert) => alert.done_at === null)

  /** What staff read of one refund: Tonight, the night's payments and the payment's sheet. */
  async function seen(paymentId: string, refundId: string) {
    const tonight = await readTonight(world.app, reader())
    if (!tonight.ok) throw new Error(tonight.code)
    const night = await readNightPayments(world.app, reader())
    if (!night.ok) throw new Error(night.code)
    const sheet = await readPaymentDetail(world.app, { ...reader(), paymentId })
    if (!sheet.ok) throw new Error(sheet.code)
    const mine = <T extends { readonly refundId: string }>(rows: readonly T[] | undefined) =>
      (rows ?? []).find((row) => row.refundId === refundId)
    const record = mine(night.payments.money?.refunds)
    const line = mine(sheet.detail?.refunds)
    return {
      storno: mine(tonight.tonight.refunds?.storno) !== undefined,
      night: record && { held: record.held, sending: record.sending, failed: record.failed },
      sheet: line && { held: line.held, confirmed: line.confirmed, failed: line.failed },
      line: sheet.detail?.lines.find((one) => one.position === 1)?.refund?.state ?? null,
      total: sheet.detail?.payment.refundedMinor,
    }
  }
  const states = async (paymentId: string, kind = 'payment.refund_seen') =>
    (await logOf(paymentId, kind)).map((entry) => entry.to_state)

  /** A refund of line 1 asked for and sent: the provider took it and named it. */
  async function asked() {
    const payment = await paid()
    const refundId = refundIdOf(await tap(payment.id))
    await begun(refundId)
    const ref = `re_${randomUUID()}`
    expect(await sent(refundId, ref)).toMatchObject({ status: 'accepted' })
    const read = (more: { failed?: boolean; pending?: boolean } = {}) =>
      observe(payment, [{ ref, amountMinor: 1_200, rf: refundId, ...more }])
    return { payment, refundId, ref, read }
  }
  /** A refund of 5.00 made on the provider's own page, first read held unless said otherwise. */
  async function outside(first: { failed?: boolean; pending?: boolean } = { pending: true }) {
    const payment = await paid()
    const ref = `re_${randomUUID()}`
    const read = (more: { failed?: boolean; pending?: boolean } = {}) =>
      observe(payment, [{ ref, amountMinor: 500, ...more }])
    expect(await read(first)).toMatchObject({ status: 'accepted' })
    const refundId = (await rowsOf(payment.id))[0]?.id ?? ''
    return { payment, refundId, ref, read }
  }

  describe('a refund Restro sent', () => {
    it('is not confirmed while the provider holds it, then is once made', async () => {
      const { payment, refundId, read } = await asked()
      expect(await read({ pending: true })).toMatchObject({ details: { changed: true } })
      const held = await rowOf(payment.id, refundId)
      expect(held.confirmed_at).toBeNull()
      expect(held.pending_at).not.toBeNull()
      // The money is gone from what can be given back, and nobody is told it was given back.
      expect(await refundedMinor(payment.id)).toBe(1_200)
      expect(await seen(payment.id, refundId)).toMatchObject({
        night: { held: true, sending: true, failed: false },
        sheet: { held: true, confirmed: false, failed: false },
        line: 'sending',
        total: 0,
      })

      expect(await read()).toMatchObject({ details: { changed: true } })
      const made = await rowOf(payment.id, refundId)
      expect(made.confirmed_at).not.toBeNull()
      expect(made.pending_at).toBeNull()
      expect(await refundedMinor(payment.id)).toBe(1_200)
      expect(await seen(payment.id, refundId)).toMatchObject({
        night: { held: false, sending: false },
        sheet: { held: false, confirmed: true },
        total: 1_200,
      })
    })

    it('that fails after it was held goes the way of any failed refund', async () => {
      const { payment, refundId, read } = await asked()
      await read({ pending: true })
      await read({ failed: true })
      const row = await rowOf(payment.id, refundId)
      expect(row.failed_at).not.toBeNull()
      expect(row.confirmed_at).toBeNull()
      expect(row.pending_at).toBeNull()
      expect(await refundedMinor(payment.id)).toBe(0)
      // The same line can be given back again, as after any failed refund.
      expect(await tap(payment.id)).toMatchObject({ status: 'accepted' })
    })

    it('counts once against what is left: the other line can still be given back', async () => {
      const { payment, read } = await asked()
      await read({ pending: true })
      expect((await tap(payment.id)).status).not.toBe('accepted')
      const second = await tap(payment.id, 2)
      expect(second).toMatchObject({ status: 'accepted' })
      expect(Number((await rowOf(payment.id, refundIdOf(second))).amount_minor)).toBe(1_000)
    })

    it('is not in the list of refunds still to send or to find', async () => {
      const { payment, refundId, read } = await asked()
      await read({ pending: true })
      const ids: string[] = []
      for await (const entry of pendingRefunds(world.app)) {
        if ('refund' in entry) ids.push(entry.refund.refundId)
      }
      expect(ids).not.toContain(refundId)
      expect(await rowsOf(payment.id)).toHaveLength(1)
    })
  })

  describe('a refund made on the provider’s own page', () => {
    it('reads as held, with no storno asked for, until it is made', async () => {
      const { payment, refundId, read } = await outside()
      expect(await refundedMinor(payment.id)).toBe(500)
      expect(await seen(payment.id, refundId)).toMatchObject({
        storno: false,
        night: { held: true, failed: false },
        sheet: { held: true, confirmed: false },
        total: 0,
      })
      expect(await states(payment.id)).toEqual(['held'])
      // The line is stored under its payment, found here by the refund it names.
      const written = await world.owner.query<{ payment_id: string | null; to_state: string }>(
        `select payment_id, to_state from restro.log_entries
          where venue_id = $1 and details->>'refundId' = $2`,
        [world.venueId, refundId],
      )
      expect(written.rows).toEqual([{ payment_id: payment.id, to_state: 'held' }])
      expect(await storno(refundId)).toMatchObject({ status: 'refused' })
      expect(await noReceipt(refundId)).toMatchObject({ status: 'refused' })
      const [alert, ...others] = await alertsOf(payment.id)
      expect(others).toEqual([])
      expect(alert?.details).toMatchObject({ held: true, outsideRestro: true })
      expect(
        quietReceivers('payment_refunded', alert?.details ?? {}, { ordering: true }),
      ).toContain('venueTelegram')

      await read()
      expect(await refundedMinor(payment.id)).toBe(500)
      expect(await seen(payment.id, refundId)).toMatchObject({
        storno: true,
        night: { held: false },
        sheet: { held: false, confirmed: true },
        total: 500,
      })
      expect(await states(payment.id)).toEqual(['held', 'seen'])
      const open = await openAlerts(payment.id)
      expect(open).toHaveLength(1)
      expect(open[0]?.details.held).toBeUndefined()
      expect(
        quietReceivers('payment_refunded', open[0]?.details ?? {}, { ordering: true }),
      ).not.toContain('venueTelegram')
      expect(await storno(refundId)).toMatchObject({ status: 'accepted' })
    })

    it('that fails after it was held asks for nothing', async () => {
      const { payment, refundId, read } = await outside()
      await read({ failed: true })
      expect(await refundedMinor(payment.id)).toBe(0)
      expect(await seen(payment.id, refundId)).toMatchObject({
        storno: false,
        night: { held: false, failed: true },
        sheet: { held: false, failed: true },
        total: 0,
      })
      expect(await openAlerts(payment.id)).toEqual([])
      expect(await states(payment.id)).toEqual(['held', 'failed'])
    })

    it('made at its first reading is as it always was', async () => {
      const { payment, refundId } = await outside({})
      expect((await rowOf(payment.id, refundId)).pending_at).toBeNull()
      expect(await seen(payment.id, refundId)).toMatchObject({
        storno: true,
        night: { held: false },
        total: 500,
      })
      expect(await states(payment.id)).toEqual(['seen'])
    })

    it('held since an earlier service day is asked for once made', async () => {
      const { payment, refundId, read } = await outside()
      await world.owner.query(
        `update restro.payment_refunds set service_date = service_date - 1, seen_at = seen_at - interval '1 day'
          where id = $1`,
        [refundId],
      )
      await read()
      expect((await seen(payment.id, refundId)).storno).toBe(true)
      expect((await seen(payment.id, refundId)).night).toMatchObject({ held: false })
    })
  })

  it('held outside Restro since an earlier service day, it is on that night’s list and no later one', async () => {
    const { payment, refundId, read } = await outside()
    expect((await seen(payment.id, refundId)).night).toMatchObject({ held: true })
    for (const table of ['payments', 'payment_refunds']) {
      await world.owner.query(
        `update restro.${table} set service_date = service_date - 1
          where ${table === 'payments' ? 'id' : 'payment_id'} = $1`,
        [payment.id],
      )
    }
    expect((await seen(payment.id, refundId)).night).toBeUndefined()
    // Once made it asks for its storno, so a later night lists it.
    await read()
    expect((await seen(payment.id, refundId)).night).toMatchObject({ held: false })
  })

  describe('the order readings come in', () => {
    it('held at every reading is recorded and told once', async () => {
      const { payment, refundId, read } = await outside()
      const first = await rowOf(payment.id, refundId)
      for (let n = 0; n < 3; n += 1) {
        expect(await read({ pending: true })).toMatchObject({ details: { changed: false } })
      }
      expect((await rowOf(payment.id, refundId)).pending_at).toEqual(first.pending_at)
      expect(await states(payment.id)).toEqual(['held'])
      expect(await alertsOf(payment.id)).toHaveLength(1)
    })

    it('an older "held" written after "made" is put right by the next reading, telling nobody twice', async () => {
      const { payment, refundId, read } = await outside()
      await read()
      expect(await storno(refundId)).toMatchObject({ status: 'accepted' })
      const told = (await alertsOf(payment.id)).length
      await read({ pending: true })
      // Said as it was last read, and the storno a person made stays made.
      expect((await rowOf(payment.id, refundId)).storno_at).not.toBeNull()
      await read()
      expect((await rowOf(payment.id, refundId)).pending_at).toBeNull()
      expect(await alertsOf(payment.id)).toHaveLength(told)
      expect(await refundedMinor(payment.id)).toBe(500)
      expect((await seen(payment.id, refundId)).total).toBe(500)
    })

    it('an older "held" written after Restro’s own was made does the same', async () => {
      const { payment, refundId, read } = await asked()
      await read()
      await read({ pending: true })
      expect(await refundedMinor(payment.id)).toBe(1_200)
      await read()
      const row = await rowOf(payment.id, refundId)
      expect(row.confirmed_at).not.toBeNull()
      expect(row.pending_at).toBeNull()
    })
  })

  const HELD = 'payment_refund_held'
  /** What the worker says after a reading of a held refund. */
  const said = (refundId: string, listed: boolean | null = true) =>
    run({ type: 'payment.refund_held', refundId, listed }, worker())
  /** The refund was found held this many hours earlier than it was. */
  const heldEarlier = (refundId: string, hours: number) =>
    world.owner.query(
      'update restro.payment_refunds set pending_at = pending_at - make_interval(hours => $2) where id = $1',
      [refundId, hours],
    )
  /** The card's held refunds as the hourly reading takes them; undefined where it reads no more. */
  const readAgain = async (paymentId: string) =>
    (await heldRefundReads(world.app)).find((one) => one.paymentId === paymentId)

  /** The payments any reading takes in the 24 hours that begin so many days from now. */
  const readInTheNightOf = async (days: number) => {
    const found = (await heldRefundReads(world.app)).map((one) => one.paymentId)
    for (let hour = 0; hour < 24; hour += 1) {
      const now = new Date(Date.now() + (days * 24 + hour) * 3_600_000)
      for (const one of await nightlyRefundReads(world.app, now)) found.push(one.paymentId)
    }
    return found
  }

  describe.each([
    ['asked for by Restro', () => asked()],
    ['made outside Restro', () => outside()],
  ] as const)('held for a day, %s', (_, start) => {
    it('tells the people who see a failed refund once, and ends when it is made', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await heldEarlier(refundId, 23)
      expect((await readAgain(payment.id))?.refunds).toMatchObject([{ untoldForADay: false }])
      expect(await said(refundId)).toMatchObject({ details: { changed: false } })
      expect(await alertsOf(payment.id, HELD)).toEqual([])

      await heldEarlier(refundId, 2)
      expect((await readAgain(payment.id))?.refunds).toMatchObject([{ untoldForADay: true }])
      expect(await said(refundId)).toMatchObject({ details: { changed: true } })
      expect(await said(refundId)).toMatchObject({ details: { changed: false } })
      expect((await readAgain(payment.id))?.refunds).toMatchObject([{ untoldForADay: false }])
      expect(await openAlerts(payment.id, HELD)).toMatchObject([
        { details: { paymentId: payment.id, refundId, providerKind: 'sim-pay' } },
      ])

      await read()
      expect(await openAlerts(payment.id, HELD)).toEqual([])
      expect(await readAgain(payment.id)).toBeUndefined()
      // Held again by an older reading: told once for good.
      await read({ pending: true })
      await heldEarlier(refundId, 30)
      expect(await said(refundId)).toMatchObject({ details: { changed: false } })
      expect(await alertsOf(payment.id, HELD)).toHaveLength(1)
    })

    it('ends when it fails, and is not read again', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await heldEarlier(refundId, 25)
      await said(refundId)
      expect(await openAlerts(payment.id, HELD)).toHaveLength(1)
      await read({ failed: true })
      expect(await openAlerts(payment.id, HELD)).toEqual([])
      expect(await readAgain(payment.id)).toBeUndefined()
      expect(await said(refundId)).toMatchObject({ details: { changed: false } })
    })

    it('ends as not known once Restro is gone from the account, and nothing says it was made or failed', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await heldEarlier(refundId, 25)
      const refunded = await refundedMinor(payment.id)
      await removed()
      expect(await readAgain(payment.id)).toMatchObject({ removed: true })
      // Not for a day's alert: nobody can read it any more.
      expect(await said(refundId)).toMatchObject({ details: { changed: false } })
      expect(await alertsOf(payment.id, HELD)).toEqual([])
      expect(await said(refundId, null)).toMatchObject({ details: { changed: true } })
      expect(await said(refundId, null)).toMatchObject({ details: { changed: false } })
      expect(await readAgain(payment.id)).toBeUndefined()
      const row = await rowOf(payment.id, refundId)
      expect(row).toMatchObject({ confirmed_at: null, failed_at: null })
      expect(row.unknown_at).not.toBeNull()
      // It still counts as asked for.
      expect(await refundedMinor(payment.id)).toBe(refunded)
    })

    it('goes on while Restro still reaches the account, whoever says it can’t be read', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await removed('key_refused')
      expect(await said(refundId, null)).toMatchObject({ details: { changed: false } })
      expect((await rowOf(payment.id, refundId)).unknown_at).toBeNull()
      expect(await readAgain(payment.id)).toMatchObject({ removed: false })
    })

    it('ends as not known once the provider’s list no longer holds it, and nothing says it was made or failed', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await heldEarlier(refundId, 25)
      await said(refundId)
      const refunded = await refundedMinor(payment.id)
      const logged = (await logOf(payment.id, 'payment.refund_seen')).length
      expect(await observe(payment, [])).toMatchObject({ status: 'accepted' })
      expect(await said(refundId, false)).toMatchObject({ details: { changed: true } })
      expect(await said(refundId, false)).toMatchObject({ details: { changed: false } })
      expect(await readAgain(payment.id)).toBeUndefined()
      const row = await rowOf(payment.id, refundId)
      expect(row).toMatchObject({ confirmed_at: null, failed_at: null, answer: null })
      expect(row.unknown_at).not.toBeNull()
      expect(await refundedMinor(payment.id)).toBe(refunded)
      expect(await logOf(payment.id, 'payment.refund_seen')).toHaveLength(logged)
      expect(await openAlerts(payment.id, HELD)).toEqual([])
      // Held again on a later list: read every hour again, and nobody is asked.
      await read({ pending: true })
      expect((await seen(payment.id, refundId)).sheet).toMatchObject({ held: true })
      expect(await readAgain(payment.id)).toBeDefined()
      expect(await refundedMinor(payment.id)).toBe(refunded)
      // And once made, what the provider says is recorded.
      await read()
      expect((await seen(payment.id, refundId)).sheet).toMatchObject({ held: false, failed: false })
      expect(await rowOf(payment.id, refundId)).toMatchObject({ pending_at: null, failed_at: null })
      expect(await refundedMinor(payment.id)).toBe(refunded)
    })

    it('is read again after its own service day where the provider’s list no longer holds it', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      await observe(payment, [])
      await said(refundId, false)
      const ordinary = await paid()
      expect(await readInTheNightOf(3)).toContain(payment.id)
      expect(await readInTheNightOf(3)).not.toContain(ordinary.id)
    })

    it('asks a person how it ended once the provider’s complete list no longer holds it', async () => {
      const { payment, refundId, read } = await start()
      await read({ pending: true })
      expect(await observe(payment, [])).toMatchObject({ status: 'accepted' })
      await said(refundId, false)
      const tonight = await readTonight(world.app, reader())
      if (!tonight.ok) throw new Error(tonight.code)
      expect((tonight.tonight.refunds?.unknown ?? []).map((row) => row.refundId)).toContain(
        refundId,
      )
      const now = await seen(payment.id, refundId)
      expect(now.night).toMatchObject({ held: false })
      expect(now.sheet).toMatchObject({ held: false })
      expect(
        await run({ type: 'payment.refund_answer', refundId, answer: 'not_refunded' }, by(milaId)),
      ).toMatchObject({ status: 'accepted' })
    })
  })

  describe('a refund made on the provider’s own page that nobody knows the end of (#1412)', () => {
    /** One of this amount, held, that the provider's complete list no longer holds. */
    async function lost(amountMinor = 500) {
      const payment = await paid()
      const ref = `re_${randomUUID()}`
      const read = (more: { failed?: boolean; pending?: boolean } = {}) =>
        observe(payment, [{ ref, amountMinor, ...more }])
      await read({ pending: true })
      const refundId = (await rowsOf(payment.id))[0]?.id ?? ''
      await observe(payment, [])
      expect(await said(refundId, false)).toMatchObject({ details: { changed: true } })
      return { payment, refundId, ref, read }
    }
    const answer = (refundId: string, value: 'refunded' | 'not_refunded') =>
      run({ type: 'payment.refund_answer', refundId, answer: value }, by(milaId))

    it('stays on the list of a later night until somebody answers', async () => {
      const { payment, refundId } = await lost()
      for (const table of ['payments', 'payment_refunds']) {
        await world.owner.query(
          `update restro.${table} set service_date = service_date - 1
            where ${table === 'payments' ? 'id' : 'payment_id'} = $1`,
          [payment.id],
        )
      }
      expect((await seen(payment.id, refundId)).night).toMatchObject({ held: false, failed: false })
      await answer(refundId, 'not_refunded')
      expect((await seen(payment.id, refundId)).night).toBeUndefined()
    })

    it('takes no storno before somebody says that it was refunded', async () => {
      const { payment, refundId } = await lost()
      expect((await seen(payment.id, refundId)).storno).toBe(false)
      expect(await storno(refundId)).toMatchObject({ status: 'refused', code: 'invalid_command' })
      expect((await rowOf(payment.id, refundId)).storno_at).toBeNull()
      await answer(refundId, 'refunded')
      expect((await seen(payment.id, refundId)).storno).toBe(true)
      expect(await storno(refundId)).toMatchObject({ status: 'accepted' })
    })

    it('the provider lists it after its storno was made: nobody is told to make one', async () => {
      const { payment, refundId, read } = await lost()
      await answer(refundId, 'refunded')
      expect(await storno(refundId)).toMatchObject({ status: 'accepted' })
      await read()
      expect((await rowOf(payment.id, refundId)).pending_at).toBeNull()
      expect((await seen(payment.id, refundId)).storno).toBe(false)
      expect(await openAlerts(payment.id)).toEqual([])
    })

    it('nobody reads the money as given back before somebody says so', async () => {
      const { payment, refundId } = await lost(2_200)
      expect(await seen(payment.id, refundId)).toMatchObject({
        sheet: { confirmed: false },
        total: 0,
      })
      await answer(refundId, 'refunded')
      expect(await seen(payment.id, refundId)).toMatchObject({ total: 2_200 })
      // A person's word is never shown as the provider's.
      expect((await rowOf(payment.id, refundId)).confirmed_at).toBeNull()
    })

    it('holds its money back from every other refund until somebody says that it wasn’t refunded', async () => {
      const { payment, refundId, ref } = await lost(1_500)
      expect(await refundedMinor(payment.id)).toBe(1_500)
      const tooMuch = { status: 'refused', code: 'refund_above_payment' }
      expect(await tap(payment.id, 1)).toMatchObject(tooMuch)
      expect(await tap(payment.id, 2)).toMatchObject(tooMuch)
      await answer(refundId, 'not_refunded')
      expect(await refundedMinor(payment.id)).toBe(0)
      expect(await tap(payment.id, 1)).toMatchObject({ status: 'accepted' })
      // The provider lists the first one after all: it counts again, and nothing more can be asked for.
      await observe(payment, [{ ref, amountMinor: 1_500 }])
      expect(await refundedMinor(payment.id)).toBe(1_500)
      expect(await tap(payment.id, 2)).toMatchObject(tooMuch)
      expect((await seen(payment.id, refundId)).sheet).toMatchObject({
        confirmed: true,
        failed: false,
      })
    })
  })

  describe('reading held refunds again', () => {
    it('takes a card with two of them once, longest held first', async () => {
      const payment = await paid()
      const both = (pending: boolean) =>
        ['a', 'b'].map((ref) => ({ ref: `re_${payment.id}_${ref}`, amountMinor: 300, pending }))
      await observe(payment, both(true))
      const rows = await rowsOf(payment.id)
      await heldEarlier(rows[1]?.id ?? '', 2)
      expect(
        (await heldRefundReads(world.app)).filter((one) => one.paymentId === payment.id),
      ).toEqual([
        expect.objectContaining({
          holdId: null,
          providerPaymentRef: payment.ref,
          refunds: [
            expect.objectContaining({ refundId: rows[1]?.id }),
            expect.objectContaining({ refundId: rows[0]?.id }),
          ],
        }),
      ])
      await observe(payment, both(false))
      expect(await readAgain(payment.id)).toBeUndefined()
    })

    it('goes on while Restro’s access is only paused: that may come back', async () => {
      const { payment } = await outside()
      await removed('key_refused')
      expect(await readAgain(payment.id)).toBeDefined()
    })

    it('says nothing of a held refund as one that was never read back', async () => {
      const { payment, refundId, read } = await asked()
      await read({ pending: true })
      await world.owner.query(
        "update restro.payment_refunds set seen_at = seen_at - interval '3 days' where id = $1",
        [refundId],
      )
      await world.owner.query(
        "update restro.log_entries set at = at - interval '3 days' where payment_id = $1",
        [payment.id],
      )
      expect(await run({ type: 'payment.refund_unread', refundId }, worker())).toMatchObject({
        details: { changed: false },
      })
      expect(await alertsOf(payment.id, 'payment_stuck')).toEqual([])
    })
  })

  // The app before this change says a held refund was made, and never writes `pending_at`.
  describe('a row the older app wrote', () => {
    it('confirmed while held: reads as made until the next reading says it is held', async () => {
      const { payment, refundId, read } = await asked()
      await read() // the older app's reading of a held refund
      expect((await seen(payment.id, refundId)).total).toBe(1_200)
      await read({ pending: true })
      const row = await rowOf(payment.id, refundId)
      expect(row.confirmed_at).toBeNull()
      expect(row.pending_at).not.toBeNull()
      expect(await seen(payment.id, refundId)).toMatchObject({ line: 'sending', total: 0 })
      await read()
      expect(await seen(payment.id, refundId)).toMatchObject({ total: 1_200 })
    })

    it('added as made while held: its storno is not asked for while held, nor told twice', async () => {
      const { payment, refundId, read } = await outside({})
      expect(await alertsOf(payment.id)).toHaveLength(1)
      await read({ pending: true })
      expect(await seen(payment.id, refundId)).toMatchObject({ storno: false, total: 0 })
      await read()
      expect(await seen(payment.id, refundId)).toMatchObject({ storno: true, total: 500 })
      expect(await alertsOf(payment.id)).toHaveLength(1)
      expect(await openAlerts(payment.id)).toHaveLength(1)
    })

    it('held, then confirmed by the older app: still reads as held until it is made', async () => {
      const { payment, refundId, read } = await asked()
      await read({ pending: true })
      await world.owner.query(
        'update restro.payment_refunds set confirmed_at = now() where id = $1',
        [refundId],
      )
      expect(await seen(payment.id, refundId)).toMatchObject({
        sheet: { held: true, confirmed: false },
        total: 0,
      })
      await read()
      expect(await seen(payment.id, refundId)).toMatchObject({
        sheet: { held: false, confirmed: true },
        total: 1_200,
      })
    })
  })
})
