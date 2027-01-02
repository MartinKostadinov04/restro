// A refund whose result nobody knows, and what staff record about it (#1290, D214), on a real Postgres
// as the restro_app role. The first table is the rule itself: from the worker's stored steps alone it
// says when Restro's removal from the payment account ends a refund as "not known" and when as
// "failed". The rest follows one such refund: a late word of the provider's, each answer, two people,
// taking an answer back, the storno, the night's figures, and that no second refund can be asked for.
// Then the refund a person recorded as not made: Tonight's row and each of its ends. Last, a storno
// asked for only where a receipt may exist, and what the alert says of it. Every step runs the real
// commands.
// Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import {
  applyService,
  readLog,
  readNightPayments,
  readPaymentDetail,
  readTonight,
  type ServiceCommand,
} from './index'
import type { Who } from './night-read'
import { paymentNumberOf } from './payment-number'
import { refundKey } from './refund-steps'

describe.skipIf(!hasDatabase)('refunds nobody knows the end of (as the restro_app role)', () => {
  let world: ServiceWorld
  let annId: string
  let milaId: string
  let nikolaId: string
  let radaId: string
  let doraId: string
  let deviceUserId: string
  const deviceSession = `device-${randomUUID()}`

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
    world = await openServiceWorld('refund-answers')
    annId = await person('Ann', ['alerts.answer'])
    milaId = await person('Mila', ['night.view_full', 'log.view', 'money.follow_up'])
    nikolaId = await person('Nikola', ['night.view_full', 'log.view', 'money.follow_up'])
    // Follows up on money and answers alerts.
    doraId = await person('Dora', ['night.view_full', 'alerts.answer', 'money.follow_up'])
    // Follows up on money, but reads no tips.
    radaId = await person('Rada', ['money.follow_up'])
    deviceUserId = await world.addUser('member')
    await world.addSharedDevice(deviceSession)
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
      jobId: `refund-answers-${randomUUID()}`,
      via: origin === 'staff' ? 'tonight' : 'worker',
    }) as ServiceContext
  const run = async (command: unknown, ctx: ServiceContext) =>
    (await applyService(world.app, command as ServiceCommand, ctx)).result
  const by = (userId: string) => context(user(userId))
  const worker = () => context({ kind: 'system' }, 'worker')

  const tap = (paymentId: string, position = 1) =>
    run({ type: 'payment.refund_line', paymentId, position }, by(annId))
  const answer = (refundId: string, value: 'refunded' | 'not_refunded', who = milaId) =>
    run({ type: 'payment.refund_answer', refundId, answer: value }, by(who))
  const takeBack = (refundId: string, entry: number, who = milaId) =>
    run({ type: 'payment.refund_answer_undo', refundId, undo: { entry } }, by(who))
  const storno = (refundId: string) => run({ type: 'payment.storno_done', refundId }, by(milaId))
  const noReceipt = (refundId: string, who = milaId) =>
    run({ type: 'payment.no_receipt', refundId }, by(who))
  const entryOf = (result: unknown) =>
    (result as { details: { undoEntry: number } }).details.undoEntry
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
  const unanswered = (refundId: string) => step(refundId, 'unanswered')
  /** The provider refused the call for want of access: definite, nothing was refunded. */
  const refusedAccess = (refundId: string) =>
    step(refundId, 'failed', { code: 'access_lost', requestId: null })
  /** The provider's list of the card's refunds could not be read. */
  const unread = (refundId: string) => step(refundId, 'unread')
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
        `select id, failed_at, confirmed_at, unknown_at, provider_refund_ref, answer, answered_by,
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

  const nameOf = (who: Who | null | undefined): string | null =>
    who == null ? null : who.kind === 'person' ? who.name : who.kind
  const reader = () => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    actor: user(milaId),
  })
  /** What the screens read of one payment's refund: Tonight, the night's payments, the sheet. */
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
    const lists = tonight.tonight.refunds
    return {
      asks: {
        unknown: mine(lists?.unknown) !== undefined,
        storno: mine(lists?.storno) !== undefined,
        receiptUnknown: mine(lists?.storno)?.receiptUnknown ?? null,
        failed: mine(lists?.failed) !== undefined,
        failedBy: nameOf(mine(lists?.failed)?.recorded?.who),
      },
      record: record && {
        unknown: record.unknown,
        answer: record.answer && [record.answer.value, nameOf(record.answer.who)],
        failed: record.failed,
        receiptUnknown: record.receiptUnknown,
        noReceiptSaid: nameOf(record.noReceiptSaid?.who),
      },
      line: sheet.detail?.lines.find((line) => line.position === 1)?.refund ?? null,
      sheetRefund: mine(sheet.detail?.refunds),
      sums: night.payments.money,
    }
  }

  /** A refund of line 1 asked for, called with no answer, and then Restro was removed. */
  async function notKnown(position = 1) {
    const payment = await paid()
    const refundId = refundIdOf(await tap(payment.id, position))
    await begun(refundId)
    await unanswered(refundId)
    await removed()
    expect(await unread(refundId)).toMatchObject({
      status: 'accepted',
      details: { changed: true, unknown: true },
    })
    return { payment, refundId }
  }

  // The rule, from the stored steps: a removal ends a refund as "not known" where its last recorded
  // step is a call begun or one with no answer, and as "failed" where it was never called or its last
  // call was refused. A refusal is only recorded after the worker read the provider's list and did not
  // find the refund there, so it settles the calls before it.
  describe('what Restro’s removal makes of a refund', () => {
    type Step = (refundId: string) => Promise<unknown>
    const cases: readonly {
      readonly name: string
      readonly steps: readonly Step[]
      readonly ends: 'failed' | 'unknown'
    }[] = [
      { name: 'never called', steps: [], ends: 'failed' },
      {
        name: 'called, and refused for want of access',
        steps: [(id) => begun(id), refusedAccess],
        ends: 'failed',
      },
      {
        name: 'called with no answer, then read and not there, then refused',
        steps: [(id) => begun(id), unanswered, refusedAccess],
        ends: 'failed',
      },
      { name: 'called with no answer', steps: [(id) => begun(id), unanswered], ends: 'unknown' },
      {
        name: 'called twice, neither answered',
        steps: [(id) => begun(id), unanswered, (id) => begun(id), unanswered],
        ends: 'unknown',
      },
      {
        name: 'refused, then called again with no answer',
        steps: [(id) => begun(id), refusedAccess, (id) => begun(id, 1), unanswered],
        ends: 'unknown',
      },
      {
        name: 'removed while the first call was on its way: nothing recorded its end',
        steps: [(id) => begun(id)],
        ends: 'unknown',
      },
      {
        name: 'refused, then removed while the next call was on its way',
        steps: [(id) => begun(id), refusedAccess, (id) => begun(id, 1)],
        ends: 'unknown',
      },
      {
        name: 'called with no answer, and its list could not be read since',
        steps: [(id) => begun(id), unanswered, unread, unread],
        ends: 'unknown',
      },
    ]
    for (const reason of ['access_removed', 'account_closed']) {
      it.each(cases)(`${reason}: $name → $ends`, async ({ steps, ends }) => {
        const payment = await paid()
        const refundId = refundIdOf(await tap(payment.id))
        for (const one of steps) expect(await one(refundId)).toMatchObject({ status: 'accepted' })
        await removed(reason)
        expect(await unread(refundId)).toMatchObject({
          status: 'accepted',
          details: { changed: true },
        })
        const row = await rowOf(payment.id, refundId)
        expect({ failed: row.failed_at !== null, unknown: row.unknown_at !== null }).toEqual({
          failed: ends === 'failed',
          unknown: ends === 'unknown',
        })
        const [ended] =
          ends === 'unknown'
            ? await logOf(payment.id, 'payment.refund_unknown')
            : (await logOf(payment.id, 'payment.refund_sent')).filter(
                (entry) => entry.to_state === 'failed',
              )
        expect(ended).toMatchObject({ actor: 'system' })
      })
    }

    it('nothing but a recorded removal ends it: refused access, a pause, no answer, an outage', async () => {
      const payment = await paid()
      const refundId = refundIdOf(await tap(payment.id))
      await begun(refundId)
      await unanswered(refundId)
      for (const checks of ['{}', '{"lostReason":"access_refused"}']) {
        await world.owner.query(
          `update restro.payment_accounts set state = 'lost_access', checks = $2::jsonb where venue_id = $1`,
          [world.venueId, checks],
        )
        expect(await unread(refundId)).toMatchObject({ details: { waiting: true } })
      }
      const row = await rowOf(payment.id, refundId)
      expect([row.failed_at, row.unknown_at]).toEqual([null, null])
      // Nobody is asked while Restro still finds out by itself.
      expect(await answer(refundId, 'refunded')).toMatchObject({
        status: 'refused',
        code: 'refund_not_asked',
      })
    })

    it('a call with no answer that the provider’s list then shows is sent, whatever happens later', async () => {
      const payment = await paid()
      const refundId = refundIdOf(await tap(payment.id))
      await begun(refundId)
      await unanswered(refundId)
      const ref = `re_${randomUUID()}`
      await observe(payment, [{ ref, amountMinor: 1_200, rf: refundId }])
      await removed()
      expect(await unread(refundId)).toMatchObject({ status: 'refused', code: 'refund_sent' })
      expect(await rowOf(payment.id, refundId)).toMatchObject({
        failed_at: null,
        unknown_at: null,
        provider_refund_ref: ref,
      })
    })
  })

  /** A refund of line 1 that the provider took and named; Restro was removed before it was read back. */
  async function namedAndNotKnown() {
    const payment = await paid()
    const refundId = refundIdOf(await tap(payment.id))
    await begun(refundId)
    await sent(refundId, `re_${randomUUID()}`)
    await removed()
    expect(await unread(refundId)).toMatchObject({
      status: 'accepted',
      details: { changed: true, unknown: true },
    })
    return { payment, refundId }
  }

  it('one the provider named and nobody read back counts as refunded until somebody says it wasn’t (#1412)', async () => {
    const { payment, refundId } = await namedAndNotKnown()
    expect(await refundedMinor(payment.id)).toBe(1_200)
    const row = await rowOf(payment.id, refundId)
    expect([row.failed_at, row.confirmed_at]).toEqual([null, null])
    expect((await seen(payment.id, refundId)).asks.unknown).toBe(true)
    expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
    await answer(refundId, 'not_refunded')
    expect(await refundedMinor(payment.id)).toBe(0)
  })

  describe('while nobody knows', () => {
    it('one question on Tonight, no storno, and the guest’s money counted once', async () => {
      const { payment, refundId } = await notKnown()
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ unknown: true, storno: false, failed: false })
      expect(now.record).toMatchObject({ unknown: true, answer: null, failed: false })
      expect(now.line).toMatchObject({ state: 'unknown', answer: null })
      expect(now.sheetRefund).toMatchObject({ unknown: true })
      expect(await refundedMinor(payment.id)).toBe(0)
      const [entry] = await logOf(payment.id, 'payment.refund_unknown')
      expect(entry?.details).toMatchObject({
        refundId,
        amountMinor: 1_200,
        providerKind: 'sim-pay',
      })
    })

    it('nothing asks for the money a second time: not the tap, not the worker', async () => {
      const { payment, refundId } = await notKnown()
      await connected()
      expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
      expect(await begun(refundId, 1)).toMatchObject({
        status: 'refused',
        code: 'refund_not_known',
      })
      // Another wait changes nothing and writes nothing.
      expect(await unread(refundId)).toMatchObject({ details: { changed: false, unknown: true } })
      expect(await rowsOf(payment.id)).toHaveLength(1)
      expect(await logOf(payment.id, 'payment.refund_unknown')).toHaveLength(1)
      // The other line of the bill can still be given back.
      expect(await tap(payment.id, 2)).toMatchObject({ status: 'accepted' })
    })

    it('a storno somebody already made at the till is kept, and the question stands', async () => {
      const { payment, refundId } = await notKnown()
      expect(await storno(refundId)).toMatchObject({ details: { changed: true } })
      expect((await seen(payment.id, refundId)).asks).toMatchObject({
        unknown: true,
        storno: false,
      })
      // The money did not go back: whoever made the storno has to hear of it, with the name.
      await answer(refundId, 'not_refunded')
      expect((await seen(payment.id, refundId)).asks).toMatchObject({
        unknown: false,
        failed: true,
        failedBy: 'Mila',
      })
    })

    it('"No receipt was printed" is not recorded while nobody knows that money went back', async () => {
      const { refundId } = await notKnown()
      expect(await noReceipt(refundId)).toMatchObject({ code: 'invalid_command' })
    })

    it('a late notice of the provider’s answers it: gone through, then the ordinary storno', async () => {
      const { payment, refundId } = await notKnown()
      await observe(payment, [{ ref: 're_late_1', amountMinor: 1_200, rf: refundId }])
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ unknown: false, storno: true, receiptUnknown: false })
      expect(now.record).toMatchObject({ unknown: false, answer: null })
      expect(await refundedMinor(payment.id)).toBe(1_200)
      expect(await answer(refundId, 'refunded')).toMatchObject({
        status: 'refused',
        code: 'refund_settled',
      })
    })

    it('a late answer of the provider to the call itself: sent, and then asks nobody', async () => {
      const { payment, refundId } = await notKnown()
      expect(await sent(refundId, 're_late_2')).toMatchObject({ details: { changed: true } })
      expect((await seen(payment.id, refundId)).asks.unknown).toBe(false)
      expect(await answer(refundId, 'not_refunded')).toMatchObject({ code: 'refund_settled' })
    })

    it('a late refusal of the provider’s: it failed, as any refund that fails', async () => {
      const { payment, refundId } = await notKnown()
      expect(await step(refundId, 'failed', { code: 'declined' })).toMatchObject({
        details: { changed: true },
      })
      const now = await seen(payment.id, refundId)
      expect(now.asks.unknown).toBe(false)
      expect(now.record).toMatchObject({ unknown: false, failed: true, answer: null })
    })
  })

  describe('"It was refunded"', () => {
    it('counts as refunded, asks for the storno, and is not the provider’s confirmation', async () => {
      const { payment, refundId } = await notKnown()
      expect(await answer(refundId, 'refunded')).toMatchObject({
        status: 'accepted',
        details: { refundId, answer: 'refunded', changed: true },
      })
      expect(await rowOf(payment.id, refundId)).toMatchObject({
        answer: 'refunded',
        answered_by: `user:${milaId}`,
        confirmed_at: null,
        failed_at: null,
        provider_refund_ref: null,
      })
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ unknown: false, storno: true, failed: false })
      expect(now.record).toMatchObject({ unknown: false, answer: ['refunded', 'Mila'] })
      expect(now.line).toMatchObject({ answer: { value: 'refunded' } })
      // The refunded total is the provider's word only.
      expect(await refundedMinor(payment.id)).toBe(0)
      // Nobody can ask for the money again, and the storno is recorded as for any refund.
      expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
      expect(await rowsOf(payment.id)).toHaveLength(1)
      expect(await storno(refundId)).toMatchObject({ details: { changed: true } })
      expect((await seen(payment.id, refundId)).asks.storno).toBe(false)
    })

    it('the provider confirms it later: once refunded, once counted, the answer kept', async () => {
      const { payment, refundId } = await notKnown()
      await answer(refundId, 'refunded')
      await storno(refundId)
      await observe(payment, [{ ref: 're_yes_1', amountMinor: 1_200, rf: refundId }])
      const row = await rowOf(payment.id, refundId)
      expect(row.confirmed_at).not.toBeNull()
      expect(row.storno_at).not.toBeNull()
      expect(row.answer).toBe('refunded')
      expect(await refundedMinor(payment.id)).toBe(1_200)
      const now = await seen(payment.id, refundId)
      expect(now.record?.answer).toBeNull()
      expect(now.asks).toMatchObject({ storno: false, unknown: false })
    })

    it('the provider says it failed after all: failed, and staff hear of it after their storno', async () => {
      const { payment, refundId } = await notKnown()
      await answer(refundId, 'refunded')
      await storno(refundId)
      await observe(payment, [{ ref: 're_yes_2', amountMinor: 1_200, rf: refundId, failed: true }])
      const row = await rowOf(payment.id, refundId)
      expect(row.failed_at).not.toBeNull()
      expect(row.answer).toBe('refunded')
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ failed: true, failedBy: null, storno: false })
      expect(now.record).toMatchObject({ failed: true, answer: null })
      expect(await refundedMinor(payment.id)).toBe(0)
    })
  })

  describe('"It wasn’t refunded"', () => {
    it('is a failed refund with a name: no storno, and the line can be given back again', async () => {
      const { payment, refundId } = await notKnown()
      expect(await answer(refundId, 'not_refunded')).toMatchObject({ details: { changed: true } })
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ unknown: false, storno: false, failed: true })
      expect(now.asks.failedBy).toBe('Mila')
      expect(now.record).toMatchObject({ failed: true, answer: ['not_refunded', 'Mila'] })
      expect(now.line).toMatchObject({ state: 'failed', answer: { value: 'not_refunded' } })
      expect(await refundedMinor(payment.id)).toBe(0)
      // Nothing sends it again by itself: only a person's new "Not served" does, as a new refund.
      expect(await rowsOf(payment.id)).toHaveLength(1)
      const next = refundIdOf(await tap(payment.id))
      expect(next).not.toBe(refundId)
      expect(await rowsOf(payment.id)).toHaveLength(2)
    })

    it('the provider shows it went through after all: its word wins and is counted once', async () => {
      const { payment, refundId } = await notKnown()
      await answer(refundId, 'not_refunded')
      expect(
        await observe(payment, [{ ref: 're_no_1', amountMinor: 1_200, rf: refundId }]),
      ).toMatchObject({ status: 'accepted', details: { refundsUnmatched: 0 } })
      const row = await rowOf(payment.id, refundId)
      expect([row.failed_at, row.answer]).toEqual([null, 'not_refunded'])
      expect(row.confirmed_at).not.toBeNull()
      expect(await refundedMinor(payment.id)).toBe(1_200)
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ storno: true, unknown: false })
      expect(now.record).toMatchObject({ failed: false, answer: null })
    })

    it('the provider’s answer to the old call comes after it: sent, not failed', async () => {
      const { payment, refundId } = await notKnown()
      await answer(refundId, 'not_refunded')
      expect(await sent(refundId, 're_no_2')).toMatchObject({ status: 'accepted' })
      expect(await rowOf(payment.id, refundId)).toMatchObject({
        failed_at: null,
        provider_refund_ref: 're_no_2',
      })
      expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
      expect(await rowsOf(payment.id)).toHaveLength(1)
    })

    // No way through Restro leads here today: an account Restro was removed from stays lost, and the
    // next link makes a new one. `connected()` clears the mark in SQL, so that "no double refund" is
    // seen to rest on the provider's own list, not on how accounts behave.
    describe('it turns up after the money was asked back again', () => {
      /** The first refund ended as failed, and `next` asked for the same money again. */
      async function askedAgain(ended: 'by a person' | 'by the provider' = 'by a person') {
        const { payment, refundId } = await notKnown()
        if (ended === 'by a person') await answer(refundId, 'not_refunded')
        else await step(refundId, 'failed', { code: 'declined' })
        expect((await rowOf(payment.id, refundId)).failed_at).not.toBeNull()
        await connected()
        return { payment, refundId, next: refundIdOf(await tap(payment.id)) }
      }
      const turnsUp = (scene: { payment: Paid; refundId: string }) =>
        observe(scene.payment, [{ ref: 're_first', amountMinor: 1_200, rf: scene.refundId }])
      const openAlerts = async (paymentId: string) =>
        (
          await world.owner.query<{ refund: string }>(
            `select details->>'refundId' as refund from restro.alerts
              where kind = 'payment_refunded' and subject_id = $1 and done_at is null`,
            [paymentId],
          )
        ).rows.map((row) => row.refund)

      /** The first refund stands, counted once, and the one asked for after it was never sent. */
      async function firstStands(scene: Awaited<ReturnType<typeof askedAgain>>) {
        const { payment, refundId, next } = scene
        const [first, second] = [await rowOf(payment.id, refundId), await rowOf(payment.id, next)]
        expect(first).toMatchObject({ failed_at: null, provider_refund_ref: 're_first' })
        expect(second.failed_at).not.toBeNull()
        expect(second).toMatchObject({ provider_refund_ref: null, storno_at: null })
        // One storno in all, asked of the refund that was made; the other is no failure to follow.
        expect((await seen(payment.id, next)).asks).toMatchObject({ storno: false, failed: false })
        expect((await seen(payment.id, refundId)).line).toMatchObject({ state: 'refunded' })
        expect(await openAlerts(payment.id)).not.toContain(next)
        // The job can't call for it any more, and the line can't be asked back a third time.
        expect(await begun(next)).toMatchObject({ status: 'refused', code: 'refund_failed' })
        expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
        expect(await rowsOf(payment.id)).toHaveLength(2)
      }

      it.each(['by a person', 'by the provider'] as const)(
        'the first ended %s: it stands, counted once, and the new one ends unsent',
        async (ended) => {
          const scene = await askedAgain(ended)
          const { payment, refundId, next } = scene
          expect(await turnsUp(scene)).toMatchObject({
            status: 'accepted',
            details: { refundsUnmatched: 0 },
          })
          await firstStands(scene)
          expect(await refundedMinor(payment.id)).toBe(1_200)
          expect((await rowOf(payment.id, refundId)).confirmed_at).not.toBeNull()
          expect((await seen(payment.id, refundId)).asks).toMatchObject({ storno: true })
          // The Log tells both, each of its own refund.
          const told = (await logOf(payment.id, 'payment.refund_sent')).slice(-2)
          expect(told.map((row) => [row.to_state, row.details])).toEqual([
            ['failed', expect.objectContaining({ refundId: next, amountMinor: 1_200 })],
            ['confirmed', expect.objectContaining({ refundId, amountMinor: 1_200 })],
          ])
          // Read again, nothing moves.
          expect(await turnsUp(scene)).toMatchObject({
            status: 'accepted',
            details: { changed: false },
          })
          expect(await refundedMinor(payment.id)).toBe(1_200)
        },
      )

      it('told by the late answer to its own call: the same', async () => {
        const scene = await askedAgain()
        expect(await sent(scene.refundId, 're_first')).toMatchObject({ status: 'accepted' })
        expect((await rowOf(scene.payment.id, scene.next)).failed_at).not.toBeNull()
        // As any refund sent, it is "refunded" only once it is read back (D72).
        expect(await turnsUp(scene)).toMatchObject({ details: { refundsUnmatched: 0 } })
        await firstStands(scene)
        expect(await refundedMinor(scene.payment.id)).toBe(1_200)
      })

      it('the new one was refused by the provider, or only waits for the list to be read: the same', async () => {
        const refusedOnce = await askedAgain()
        await begun(refusedOnce.next)
        await refusedAccess(refusedOnce.next)
        await turnsUp(refusedOnce)
        await firstStands(refusedOnce)
        await connected()
        const waiting = await askedAgain()
        expect(await unread(waiting.next)).toMatchObject({ details: { waiting: true } })
        await turnsUp(waiting)
        await firstStands(waiting)
      })

      it.each(['its call has no answer yet', 'the provider made it too'])(
        'the new one may have gone through (%s): it is left as it is',
        async (how) => {
          const scene = await askedAgain()
          await begun(scene.next)
          if (how === 'the provider made it too') await sent(scene.next, 're_second')
          expect(await turnsUp(scene)).toMatchObject({
            status: 'accepted',
            details: { refundsUnmatched: 1 },
          })
          expect((await rowOf(scene.payment.id, scene.next)).failed_at).toBeNull()
          expect((await rowOf(scene.payment.id, scene.refundId)).failed_at).not.toBeNull()
        },
      )

      // Neither has a call on record that is still open: the row itself says the money went back.
      it.each(['the provider named it', 'a person answered that it was refunded'])(
        'the new one went through (%s): it is left as it is',
        async (how) => {
          const scene = await askedAgain()
          if (how === 'the provider named it') await sent(scene.next, 're_second')
          else {
            await unread(scene.next)
            await removed()
            expect(await unread(scene.next)).toMatchObject({ details: { unknown: true } })
            expect(await answer(scene.next, 'refunded')).toMatchObject({ status: 'accepted' })
          }
          expect(await turnsUp(scene)).toMatchObject({
            status: 'accepted',
            details: { refundsUnmatched: 1 },
          })
          expect((await rowOf(scene.payment.id, scene.next)).failed_at).toBeNull()
          expect((await rowOf(scene.payment.id, scene.refundId)).failed_at).not.toBeNull()
        },
      )

      it('the storno was entered for the new one: it is the first one’s, and not asked for again', async () => {
        const scene = await askedAgain()
        expect(await storno(scene.next)).toMatchObject({ details: { changed: true } })
        await turnsUp(scene)
        await firstStands(scene)
        expect((await rowOf(scene.payment.id, scene.refundId)).storno_at).not.toBeNull()
        const { asks } = await seen(scene.payment.id, scene.refundId)
        expect(asks).toMatchObject({ storno: false, failed: false })
      })

      it('a storno was entered for each: the one too many is still told to the manager', async () => {
        const { payment, refundId } = await notKnown()
        await answer(refundId, 'refunded')
        await storno(refundId)
        await world.owner.query(
          `update restro.payment_refunds set answer = 'not_refunded', failed_at = now() where id = $1`,
          [refundId],
        )
        await connected()
        const next = refundIdOf(await tap(payment.id))
        await storno(next)
        await turnsUp({ payment, refundId })
        expect((await rowOf(payment.id, refundId)).failed_at).toBeNull()
        expect((await rowOf(payment.id, next)).failed_at).not.toBeNull()
        expect((await seen(payment.id, next)).asks).toMatchObject({ failed: true })
        expect((await seen(payment.id, refundId)).asks).toMatchObject({ failed: false })
      })
    })
  })

  describe('two people, and taking an answer back', () => {
    it('the second is told what the first recorded, and it stays', async () => {
      const { payment, refundId } = await notKnown()
      await answer(refundId, 'refunded')
      expect(await answer(refundId, 'not_refunded', nikolaId)).toMatchObject({
        status: 'refused',
        code: 'refund_answered',
        details: { answer: 'refunded' },
      })
      expect(await answer(refundId, 'refunded', nikolaId)).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect((await rowOf(payment.id, refundId)).answered_by).toBe(`user:${milaId}`)
      expect(await logOf(payment.id, 'payment.refund_answered')).toHaveLength(1)
    })

    it('at the same moment: one answer is recorded', async () => {
      const { payment, refundId } = await notKnown()
      const both = await Promise.all([
        answer(refundId, 'refunded'),
        answer(refundId, 'not_refunded', nikolaId),
      ])
      expect(both.map((one) => one.status).sort()).toEqual(['accepted', 'refused'])
      expect(await logOf(payment.id, 'payment.refund_answered')).toHaveLength(1)
    })

    it.each(['refunded', 'not_refunded'] as const)(
      '%s is taken back: nobody knows again, and every step stays in the Log',
      async (value) => {
        const { payment, refundId } = await notKnown()
        const given = await answer(refundId, value)
        expect(await takeBack(refundId, entryOf(given))).toMatchObject({
          status: 'accepted',
          details: { changed: true },
        })
        expect((await seen(payment.id, refundId)).asks).toMatchObject({
          unknown: true,
          storno: false,
          failed: false,
        })
        expect(await tap(payment.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
        expect(
          (await logOf(payment.id, 'payment.refund_answered')).map((entry) => entry.to_state),
        ).toEqual([value, 'open'])
        // The same token again takes nothing back twice.
        expect(await takeBack(refundId, entryOf(given))).toMatchObject({ status: 'refused' })
      },
    )

    it('not once the money was asked back again, nor once the provider said how it ended', async () => {
      const again = await notKnown()
      const no = await answer(again.refundId, 'not_refunded')
      await tap(again.payment.id)
      expect(await takeBack(again.refundId, entryOf(no))).toMatchObject({ code: 'undo_stale' })

      const settled = await notKnown()
      const yes = await answer(settled.refundId, 'refunded')
      await observe(settled.payment, [
        { ref: 're_undo_1', amountMinor: 1_200, rf: settled.refundId },
      ])
      expect(await takeBack(settled.refundId, entryOf(yes))).toMatchObject({ code: 'undo_stale' })
    })

    it('"It wasn’t refunded" is not taken back once the card has less left than that refund (#1412)', async () => {
      const { payment, refundId } = await namedAndNotKnown()
      const no = await answer(refundId, 'not_refunded')
      await observe(payment, [{ ref: `re_${randomUUID()}`, amountMinor: 1_001 }])
      expect(await takeBack(refundId, entryOf(no))).toMatchObject({ code: 'undo_stale' })
      expect(await refundedMinor(payment.id)).toBe(1_001)
      // With as much left as it was, the answer is taken back, and its money counts again.
      const other = await namedAndNotKnown()
      const said = await answer(other.refundId, 'not_refunded')
      await observe(other.payment, [{ ref: `re_${randomUUID()}`, amountMinor: 1_000 }])
      expect(await takeBack(other.refundId, entryOf(said))).toMatchObject({ status: 'accepted' })
      expect(await refundedMinor(other.payment.id)).toBe(2_200)
    })

    it('not with another refund’s entry, and not after its time', async () => {
      const one = await notKnown()
      const other = await notKnown()
      const given = await answer(one.refundId, 'refunded')
      await answer(other.refundId, 'refunded')
      expect(await takeBack(other.refundId, entryOf(given))).toMatchObject({
        code: 'invalid_command',
      })
      await world.owner.query(
        `update restro.log_entries set at = at - interval '1 minute' where seq = $1`,
        [entryOf(given)],
      )
      expect(await takeBack(one.refundId, entryOf(given))).toMatchObject({ code: 'undo_expired' })
    })

    it('a waiter records none of it', async () => {
      const { refundId } = await notKnown()
      expect(await answer(refundId, 'refunded', annId)).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await noReceipt(refundId, annId)).toMatchObject({ code: 'permission_denied' })
    })
  })

  // No storno was made, and none is owed: the guest still has to get the money back, so the row is on
  // Tonight until one of its ends comes.
  describe('a refund that a person says wasn’t made, on Tonight', () => {
    /** Tonight's rows of one kind for one payment, as this reader gets them. */
    async function rowsFor(
      kind: 'failed' | 'unknown',
      paymentId: string,
      actor: ServiceActor = user(milaId),
    ) {
      const read = await readTonight(world.app, { ...reader(), actor })
      if (!read.ok) throw new Error(read.code)
      const lists = read.tonight.refunds
      return !lists ? null : lists[kind].filter((row) => row.paymentId === paymentId)
    }
    const failedIds = async (paymentId: string) =>
      (await rowsFor('failed', paymentId))?.map((row) => row.refundId)
    const gotIt = (refundId: string, who = milaId) =>
      run({ type: 'payment.refund_failed_seen', refundId }, by(who))
    const undoGotIt = (refundId: string, entry: number) =>
      run({ type: 'payment.refund_failed_seen_undo', refundId, undo: { entry } }, by(milaId))
    /** Who said "Got it", as the night's payments record it. */
    const seenBy = async (refundId: string) => {
      const night = await readNightPayments(world.app, reader())
      if (!night.ok) throw new Error(night.code)
      const row = night.payments.money?.refunds.find((one) => one.refundId === refundId)
      return nameOf(row?.seen?.who)
    }
    /** Nobody knew of it, and Mila records that it wasn't refunded. */
    async function notMade(position = 1) {
      const scene = await notKnown(position)
      const given = await answer(scene.refundId, 'not_refunded')
      expect(given).toMatchObject({ status: 'accepted' })
      return { ...scene, entry: entryOf(given) }
    }
    /** The money asked back again for the same line, and not sent yet. */
    async function askAgain(paymentId: string, position = 1) {
      await connected()
      return refundIdOf(await tap(paymentId, position))
    }
    /** Asked back again, and the provider says no. */
    async function askedAndDeclined(paymentId: string) {
      const next = await askAgain(paymentId)
      await begun(next)
      await step(next, 'failed', { code: 'declined' })
      expect((await rowOf(paymentId, next)).failed_at).not.toBeNull()
      return next
    }
    /** Asked back again, and nobody knows whether it went through. */
    async function askedAndNotKnown(paymentId: string) {
      const next = await askAgain(paymentId)
      await begun(next)
      await unanswered(next)
      await removed()
      expect(await unread(next)).toMatchObject({ details: { unknown: true } })
      return next
    }
    /** Its storno was made, and then it did not go through: the provider's word, or a person's. */
    async function failedAfterStorno(whose = 'the provider') {
      const scene = await notKnown()
      expect(await storno(scene.refundId)).toMatchObject({ status: 'accepted' })
      if (whose === 'a person') await answer(scene.refundId, 'not_refunded')
      else await step(scene.refundId, 'failed', { code: 'declined' })
      expect(await rowsFor('failed', scene.payment.id)).toMatchObject([
        { refundId: scene.refundId, stornoMade: true },
      ])
      return scene
    }
    /** The payment's refunds that "Got it" is taken for: it is said for each of them. */
    async function gotItTakenFor(paymentId: string) {
      const taken: string[] = []
      for (const { id } of await rowsOf(paymentId)) {
        if ((await gotIt(id)).status === 'accepted') taken.push(id)
      }
      return taken
    }

    it('is there once: the question before, the row after, never both', async () => {
      const { payment, refundId } = await notKnown()
      // Asked for on the night after: the row names the payment's night, not the refund's.
      await world.owner.query(
        'update restro.payment_refunds set service_date = service_date + 1 where id = $1',
        [refundId],
      )
      expect(await rowsFor('unknown', payment.id)).toHaveLength(1)
      expect(await rowsFor('failed', payment.id)).toEqual([])
      await answer(refundId, 'not_refunded')
      expect(await rowsFor('unknown', payment.id)).toEqual([])
      const rows = await rowsFor('failed', payment.id)
      expect(rows).toHaveLength(1)
      // What the row's words and its place line are made of.
      const { rows: stored } = await world.owner.query<{ day: string; table_id: string }>(
        'select service_date::text as day, table_id from restro.payments where id = $1',
        [payment.id],
      )
      expect(rows?.[0]).toMatchObject({
        refundId,
        wholeCard: false,
        stornoMade: false,
        tableId: stored[0]?.table_id,
        booking: null,
        amountMinor: 1_200,
        serviceDate: stored[0]?.day,
        providerKind: 'sim-pay',
        paymentNumber: paymentNumberOf(payment.id),
      })
    })

    it('says that the storno was made where it was', async () => {
      const { payment, refundId } = await notKnown()
      await storno(refundId)
      await answer(refundId, 'not_refunded')
      expect(await rowsFor('failed', payment.id)).toMatchObject([{ refundId, stornoMade: true }])
    })

    it('"Got it" ends it, and its Undo brings it back', async () => {
      const { payment, refundId } = await notMade()
      const said = await gotIt(refundId)
      expect(said).toMatchObject({ status: 'accepted', details: { seen: true, changed: true } })
      expect(await failedIds(payment.id)).toEqual([])
      expect(await seenBy(refundId)).toBe('Mila')
      // Another person's second tap changes nothing.
      expect(await gotIt(refundId, nikolaId)).toMatchObject({ details: { changed: false } })
      expect(await undoGotIt(refundId, entryOf(said))).toMatchObject({
        status: 'accepted',
        details: { seen: false, changed: true },
      })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await seenBy(refundId)).toBeNull()
      // And it can be said again.
      expect(await gotIt(refundId)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('ends by itself three days after the failure', async () => {
      const { payment, refundId } = await notMade()
      const ago = (days: number) =>
        world.owner.query(
          `update restro.payment_refunds set failed_at = now() - $2 * interval '1 day' where id = $1`,
          [refundId, days],
        )
      await ago(2)
      expect(await failedIds(payment.id)).toEqual([refundId])
      await ago(4)
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('ends when the answer is taken back: the question is asked again', async () => {
      const { payment, refundId, entry } = await notMade()
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await takeBack(refundId, entry)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([])
      expect(await rowsFor('unknown', payment.id)).toMatchObject([{ refundId }])
      expect(await gotIt(refundId)).toMatchObject({ status: 'refused', code: 'refund_not_failed' })
    })

    it.each(['without a storno', 'after its storno'])(
      'answered again, it is back: a "Got it" said before counts for the old answer (%s)',
      async (which) => {
        const { payment, refundId, entry } = await (async () => {
          if (which === 'without a storno') return notMade()
          const scene = await notKnown()
          await storno(scene.refundId)
          return { ...scene, entry: entryOf(await answer(scene.refundId, 'not_refunded')) }
        })()
        await gotIt(refundId)
        expect(await failedIds(payment.id)).toEqual([])
        await takeBack(refundId, entry)
        await answer(refundId, 'not_refunded', nikolaId)
        expect(await failedIds(payment.id)).toEqual([refundId])
        // The night's payments say the same, and the new "Got it" is taken as one.
        expect(await seenBy(refundId)).toBeNull()
        expect(await gotIt(refundId, nikolaId)).toMatchObject({ details: { changed: true } })
        expect(await failedIds(payment.id)).toEqual([])
        expect(await seenBy(refundId)).toBe('Nikola')
      },
    )

    it('ends when the provider says later that the money went back', async () => {
      const { payment, refundId } = await notMade()
      expect(await failedIds(payment.id)).toEqual([refundId])
      await observe(payment, [{ ref: 're_tonight_1', amountMinor: 1_200, rf: refundId }])
      expect(await failedIds(payment.id)).toEqual([])
      expect(await rowsFor('unknown', payment.id)).toEqual([])
    })

    it('ends when the money is asked back again for the line', async () => {
      const { payment, refundId } = await notMade()
      expect(await failedIds(payment.id)).toEqual([refundId])
      const next = await askAgain(payment.id)
      expect(next).not.toBe(refundId)
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotIt(refundId)).toMatchObject({ status: 'refused', code: 'refund_settled' })
    })

    it('gone while the new refund is under way, and back when the provider declines it', async () => {
      const { payment, refundId } = await notMade()
      const next = await askAgain(payment.id)
      await begun(next)
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
      await step(next, 'failed', { code: 'declined' })
      expect((await rowOf(payment.id, next)).failed_at).not.toBeNull()
      // The money didn't go back, and the new refund has no row of its own.
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId, amountMinor: 1_200, stornoMade: false },
      ])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('several new ones fail: one row, the newest that a person said wasn’t made', async () => {
      const { payment, refundId } = await notMade()
      await askedAndDeclined(payment.id)
      await askedAndDeclined(payment.id)
      expect(await failedIds(payment.id)).toEqual([refundId])
      const last = await askedAndNotKnown(payment.id)
      expect(await failedIds(payment.id)).toEqual([])
      expect(await rowsFor('unknown', payment.id)).toMatchObject([{ refundId: last }])
      await answer(last, 'not_refunded')
      expect(await failedIds(payment.id)).toEqual([last])
      await askedAndDeclined(payment.id)
      expect(await failedIds(payment.id)).toEqual([last])
      // Seen, it does not bring the first one back.
      expect(await gotItTakenFor(payment.id)).toEqual([last])
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('the new one fails after its storno: that row is the one, and the first does not come back', async () => {
      const { payment, refundId } = await notMade()
      const next = await askAgain(payment.id)
      await storno(next)
      await begun(next)
      await step(next, 'failed', { code: 'declined' })
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId: next, stornoMade: true },
      ])
      expect(await gotIt(refundId)).toMatchObject({ status: 'refused', code: 'refund_settled' })
      expect(await gotItTakenFor(payment.id)).toEqual([next])
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('ends for good when the new refund goes through', async () => {
      const { payment } = await notMade()
      const next = await askAgain(payment.id)
      await begun(next)
      await sent(next, 're_tonight_5')
      await observe(payment, [{ ref: 're_tonight_5', amountMinor: 1_200, rf: next }])
      expect((await rowOf(payment.id, next)).confirmed_at).not.toBeNull()
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
    })

    it('"Got it" said before the money was asked back again still counts when that fails, and so does its Undo', async () => {
      const { payment, refundId } = await notMade()
      const said = await gotIt(refundId)
      const next = await askAgain(payment.id)
      await begun(next)
      await step(next, 'failed', { code: 'declined' })
      expect(await failedIds(payment.id)).toEqual([])
      expect(await seenBy(refundId)).toBe('Mila')
      expect(await undoGotIt(refundId, entryOf(said))).toMatchObject({
        status: 'accepted',
        details: { seen: false, changed: true },
      })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('two for one line, neither made: only the new one is there, until the first turns up', async () => {
      const { payment, refundId } = await notMade()
      const next = await askedAndNotKnown(payment.id)
      await answer(next, 'not_refunded')
      expect(await failedIds(payment.id)).toEqual([next])
      // The money of the line went back after all, by the first one.
      await observe(payment, [{ ref: 're_tonight_2', amountMinor: 1_200, rf: refundId }])
      expect((await rowOf(payment.id, refundId)).failed_at).toBeNull()
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotIt(next)).toMatchObject({ status: 'refused', code: 'refund_settled' })
    })

    it.each(['the provider', 'a person'])(
      'one that failed after its storno ends when the money goes back by a new one (%s said it failed)',
      async (whose) => {
        const { payment } = await failedAfterStorno(whose)
        const next = await askAgain(payment.id)
        // Under way: the new refund speaks for the money.
        expect(await failedIds(payment.id)).toEqual([])
        await begun(next)
        await sent(next, 're_tonight_6')
        await observe(payment, [{ ref: 're_tonight_6', amountMinor: 1_200, rf: next }])
        expect((await rowOf(payment.id, next)).confirmed_at).not.toBeNull()
        expect(await failedIds(payment.id)).toEqual([])
        expect(await gotItTakenFor(payment.id)).toEqual([])
      },
    )

    it.each(['the provider', 'a person'])(
      'one that failed after its storno, then a new one a person says wasn’t made: only the new one (%s said it failed)',
      async (whose) => {
        const { payment } = await failedAfterStorno(whose)
        const next = await askedAndNotKnown(payment.id)
        await answer(next, 'not_refunded')
        expect(await rowsFor('failed', payment.id)).toMatchObject([
          { refundId: next, stornoMade: false },
        ])
        expect(await gotItTakenFor(payment.id)).toEqual([next])
        expect(await failedIds(payment.id)).toEqual([])
      },
    )

    it('one that failed after its storno stays beside a new one that was made only once that one has its storno too', async () => {
      const { payment, refundId } = await failedAfterStorno()
      const next = await askAgain(payment.id)
      await begun(next)
      await sent(next, 're_tonight_7')
      await observe(payment, [{ ref: 're_tonight_7', amountMinor: 1_200, rf: next }])
      // One storno and one refund made: nothing is wrong, and the failed one has no row.
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
      // Two stornos for money that went back once.
      expect(await storno(next)).toMatchObject({ details: { changed: true } })
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId, stornoMade: true, recorded: null },
      ])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])

      // While the new one is only under way, its storno says nothing of the kind.
      const other = await failedAfterStorno()
      await storno(await askAgain(other.payment.id))
      expect(await failedIds(other.payment.id)).toEqual([])
    })

    it('one a person says wasn’t made has no row beside a made one, until both have a storno', async () => {
      const { payment, refundId } = await failedAfterStorno('a person')
      const next = await askAgain(payment.id)
      await begun(next)
      await sent(next, 're_tonight_8')
      await observe(payment, [{ ref: 're_tonight_8', amountMinor: 1_200, rf: next }])
      // Its row would say that the guest still has to get the money back.
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
      await storno(next)
      // Now it says that two stornos were made, and nobody's "It wasn't refunded" (#1412).
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId, twoStornosMinor: 1_200, recorded: null, stillOwed: false },
      ])
    })

    it('one that failed after its storno, then a new one nobody knows the end of: only the question', async () => {
      const { payment } = await failedAfterStorno()
      const next = await askedAndNotKnown(payment.id)
      expect(await rowsFor('unknown', payment.id)).toMatchObject([{ refundId: next }])
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
    })

    it('one that failed after its storno: gone while a new one is under way, back when that is declined', async () => {
      const { payment, refundId } = await failedAfterStorno()
      const next = await askAgain(payment.id)
      await begun(next)
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotItTakenFor(payment.id)).toEqual([])
      await step(next, 'failed', { code: 'declined' })
      expect(await rowsFor('failed', payment.id)).toMatchObject([{ refundId, stornoMade: true }])
      const said = await gotIt(refundId)
      expect(said).toMatchObject({ status: 'accepted', details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([])
      expect(await undoGotIt(refundId, entryOf(said))).toMatchObject({ status: 'accepted' })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
    })

    it('two for one line failed after their stornos: only the new one', async () => {
      const { payment } = await failedAfterStorno()
      const next = await askAgain(payment.id)
      await storno(next)
      await begun(next)
      await step(next, 'failed', { code: 'declined' })
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId: next, stornoMade: true },
      ])
      expect(await gotItTakenFor(payment.id)).toEqual([next])
      expect(await failedIds(payment.id)).toEqual([])
    })

    it('two the venue made in the provider’s dashboard are of no line: neither ends the other', async () => {
      const payment = await paid()
      const observed = (failed: boolean) =>
        observe(payment, [
          { ref: 're_board_1', amountMinor: 500, failed },
          { ref: 're_board_2', amountMinor: 300 },
        ])
      await observed(false)
      const first = (await rowsOf(payment.id)).find((row) => Number(row.amount_minor) === 500)
      if (first === undefined) throw new Error('no refund')
      expect(await storno(first.id)).toMatchObject({ status: 'accepted' })
      await observed(true)
      // The other one went through, and says nothing about this one's money.
      expect(await rowsFor('failed', payment.id)).toMatchObject([
        { refundId: first.id, stornoMade: true },
      ])
      expect(await gotItTakenFor(payment.id)).toEqual([first.id])
    })

    /** The refund asked again goes out and is read back as made. */
    async function goesThrough(payment: Paid, refundId: string) {
      const ref = `re_${randomUUID()}`
      await begun(refundId)
      await sent(refundId, ref)
      await observe(payment, [{ ref, amountMinor: 1_200, rf: refundId }])
      expect((await rowOf(payment.id, refundId)).confirmed_at).not.toBeNull()
    }
    /** What asks for a refund's storno: Tonight's to-do, and the alert to the venue's group. */
    async function asksStorno(paymentId: string, refundId: string) {
      const { rows } = await world.owner.query<{ details: Record<string, unknown> }>(
        `select details from restro.alerts
          where kind = 'payment_refunded' and subject_id = $1 and details->>'refundId' = $2`,
        [paymentId, refundId],
      )
      return {
        todo: (await seen(paymentId, refundId)).asks.storno,
        group: rows.some((row) => row.details.noReceipt !== true),
      }
    }

    it.each(['the provider', 'a person'])(
      'money asked back again after the storno was made needs no second storno (%s said it failed)',
      async (whose) => {
        const { payment } = await failedAfterStorno(whose)
        const next = await askAgain(payment.id)
        expect(await asksStorno(payment.id, next)).toEqual({ todo: false, group: false })
        await goesThrough(payment, next)
        expect(await asksStorno(payment.id, next)).toEqual({ todo: false, group: false })
      },
    )

    it('the night’s own list says "It wasn’t refunded" only while nothing gives that money back (#1412)', async () => {
      const { payment, refundId } = await notMade()
      const said = async () => (await seen(payment.id, refundId)).record?.answer?.[0]
      expect(await said()).toBe('not_refunded')
      const next = await askAgain(payment.id)
      expect(await said()).toBeUndefined()
      await goesThrough(payment, next)
      expect(await said()).toBeUndefined()
    })

    it('a storno made for less than what goes back now does not cover it (#1412)', async () => {
      const { payment, refundId } = await failedAfterStorno()
      await world.owner.query(
        'update restro.payment_refunds set amount_minor = amount_minor - 200 where id = $1',
        [refundId],
      )
      const next = await askAgain(payment.id)
      expect(await asksStorno(payment.id, next)).toEqual({ todo: true, group: true })
    })

    it('money asked back again with no storno made yet needs its storno', async () => {
      const { payment } = await notMade()
      const next = await askAgain(payment.id)
      expect(await asksStorno(payment.id, next)).toEqual({ todo: true, group: true })
      await goesThrough(payment, next)
      expect(await asksStorno(payment.id, next)).toEqual({ todo: true, group: true })
    })

    it('a storno too many is told where a person said the first refund wasn’t made', async () => {
      const { payment, refundId } = await failedAfterStorno('a person')
      const next = await askAgain(payment.id)
      await goesThrough(payment, next)
      expect(await storno(next)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
    })

    it('a storno too many is told where a person said the new refund was made', async () => {
      const { payment, refundId } = await failedAfterStorno()
      const next = await askedAndNotKnown(payment.id)
      await answer(next, 'refunded')
      expect(await storno(next)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
    })

    it('a storno too many is told where Restro can no longer follow the new refund, and a person said it was made (#1412)', async () => {
      const { payment, refundId } = await failedAfterStorno()
      const next = await askAgain(payment.id)
      const ref = `re_${randomUUID()}`
      await begun(next)
      await sent(next, ref)
      await observe(payment, [{ ref, amountMinor: 1_200, rf: next, pending: true }])
      await run({ type: 'payment.refund_held', refundId: next, listed: false }, worker())
      expect(await failedIds(payment.id)).toEqual([])
      await answer(next, 'refunded')
      expect(await storno(next)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
    })

    it('a storno too many is told where a refund in between failed without one', async () => {
      const { payment, refundId } = await failedAfterStorno()
      const between = await askedAndNotKnown(payment.id)
      await answer(between, 'not_refunded')
      const last = await askAgain(payment.id)
      await goesThrough(payment, last)
      expect(await storno(last)).toMatchObject({ details: { changed: true } })
      expect(await failedIds(payment.id)).toEqual([refundId])
      expect(await gotItTakenFor(payment.id)).toEqual([refundId])
    })

    it('"Got it" pressed as the money is asked back again says that the payment has moved on', async () => {
      const { payment, refundId } = await notMade()
      await askAgain(payment.id)
      // A code the screen answers with "This payment has moved on".
      expect(await gotIt(refundId)).toMatchObject({ status: 'refused', code: 'refund_settled' })
    })

    /** Whether Tonight says under each failed refund's row that the guest still has to get the money. */
    const stillOwed = async (paymentId: string) =>
      (await rowsFor('failed', paymentId))?.map((row) => 'stillOwed' in row && row.stillOwed)

    /** The alerts raised about a payment beside "a refund was made", the open ones, oldest first. */
    async function otherAlerts(paymentId: string) {
      const { rows } = await world.owner.query<{ kind: string }>(
        `select a.kind from restro.alerts a
          where a.subject_id = $1 and a.kind <> 'payment_refunded'
            and a.done_at is null
          order by a.raised_at, a.id`,
        [paymentId],
      )
      return rows.map((row) => row.kind)
    }

    it.each(['made', 'held'])(
      'a refund the provider lists as %s, then as failed, is on Tonight and told once',
      async (listed) => {
        const payment = await paid()
        const refundId = refundIdOf(await tap(payment.id))
        const ref = `re_${randomUUID()}`
        await begun(refundId)
        await sent(refundId, ref)
        const one = { ref, amountMinor: 1_200, rf: refundId }
        await observe(payment, [{ ...one, pending: listed === 'held' }])
        expect(await otherAlerts(payment.id)).toEqual([])
        for (let reading = 0; reading < 2; reading += 1) {
          await observe(payment, [{ ...one, failed: true }])
        }
        expect((await rowOf(payment.id, refundId)).failed_at).not.toBeNull()
        expect(await rowsFor('failed', payment.id)).toMatchObject([
          { refundId, stornoMade: false, wholeCard: false, recorded: null },
        ])
        expect(await otherAlerts(payment.id)).toHaveLength(1)
      },
    )

    const FAILED = 'payment_refund_failed'
    const TWICE = 'payment_refund_twice'

    /** A refund that the provider listed and then said failed; its alert is open. */
    async function failedAfterListed() {
      const payment = await paid()
      const refundId = refundIdOf(await tap(payment.id))
      const ref = `re_${randomUUID()}`
      await begun(refundId)
      await sent(refundId, ref)
      const listed = { ref, amountMinor: 1_200, rf: refundId, failed: true }
      await observe(payment, [{ ...listed, failed: false }])
      await observe(payment, [listed])
      expect(await otherAlerts(payment.id)).toEqual([FAILED])
      return { payment, refundId, listed }
    }

    it('nor once the venue gives as much back in the provider’s dashboard', async () => {
      const { payment, listed } = await failedAfterListed()
      await observe(payment, [listed, { ref: `re_${randomUUID()}`, amountMinor: 1_200 }])
      expect(await otherAlerts(payment.id)).toEqual([])
      expect(await stillOwed(payment.id)).toEqual([false])
    })

    it.each(['asked for', 'held', 'not known', 'made'])(
      'nobody is told any longer that a refund failed once the money is asked back again: %s',
      async (state) => {
        const { payment, listed } = await failedAfterListed()
        expect(await stillOwed(payment.id)).toEqual([true])
        if (state === 'not known') await askedAndNotKnown(payment.id)
        else {
          const next = await askAgain(payment.id)
          if (state !== 'asked for') {
            await begun(next)
            await sent(next, 're_again')
            const again = { ref: 're_again', amountMinor: 1_200, rf: next }
            await observe(payment, [listed, { ...again, pending: state === 'held' }])
          }
        }
        expect(await otherAlerts(payment.id)).toEqual([])
        expect(await stillOwed(payment.id)).toEqual([])
      },
    )

    it.each(['declined at once', 'listed, then failed'])(
      'the next refund of the same money fails too, and that is told once: %s',
      async (how) => {
        const { payment, listed } = await failedAfterListed()
        const next = await askAgain(payment.id)
        await begun(next)
        if (how === 'declined at once') await step(next, 'failed', { code: 'declined' })
        else {
          await sent(next, 're_next')
          const again = { ref: 're_next', amountMinor: 1_200, rf: next }
          await observe(payment, [listed, again])
          for (let reading = 0; reading < 2; reading += 1) {
            await observe(payment, [listed, { ...again, failed: true }])
          }
        }
        expect(await otherAlerts(payment.id)).toEqual([FAILED])
        expect(await stillOwed(payment.id)).toEqual([true])
      },
    )

    it('the next refund fails while the alert of the first is open all the same: nobody is told twice', async () => {
      const { payment } = await failedAfterListed()
      const next = await askAgain(payment.id)
      // An app that doesn't close it beside the new refund left it open.
      await world.owner.query(
        `update restro.alerts set done_at = null, done_by = null
          where subject_id = $1 and kind = $2`,
        [payment.id, FAILED],
      )
      await begun(next)
      await step(next, 'failed', { code: 'declined' })
      expect(await otherAlerts(payment.id)).toEqual([FAILED])
    })

    it.each(['made', 'held'])(
      'a refund that fails is not told while the venue’s own of as much is %s, and is once that fails',
      async (state) => {
        const payment = await paid()
        const refundId = refundIdOf(await tap(payment.id, 2))
        await begun(refundId)
        await sent(refundId, 're_ours')
        const ours = { ref: 're_ours', amountMinor: 1_000, rf: refundId }
        const theirs = { ref: 're_theirs', amountMinor: 1_000, pending: state === 'held' }
        await observe(payment, [{ ...ours, pending: true }])
        await observe(payment, [{ ...ours, pending: true }, theirs])
        await observe(payment, [{ ...ours, failed: true }, theirs])
        expect(await otherAlerts(payment.id)).toEqual([])
        expect(await stillOwed(payment.id)).toEqual([false])
        await observe(payment, [
          { ...ours, failed: true },
          { ...theirs, pending: false, failed: true },
        ])
        expect(await otherAlerts(payment.id)).toEqual([FAILED])
      },
    )

    it('one made in the provider’s dashboard, held, seen by somebody and then failed, is told', async () => {
      const payment = await paid()
      const held = { ref: 're_dashboard', amountMinor: 2_200 }
      await observe(payment, [{ ...held, pending: true }])
      const { rows } = await world.owner.query<{ id: string }>(
        'select id from restro.alerts where subject_id = $1 and done_at is null',
        [payment.id],
      )
      for (const { id } of rows) {
        expect(await run({ type: 'alert.done', alertId: id }, by(doraId))).toMatchObject({
          status: 'accepted',
        })
      }
      for (let reading = 0; reading < 2; reading += 1) {
        await observe(payment, [{ ...held, failed: true }])
      }
      expect(await otherAlerts(payment.id)).toEqual([FAILED])
      expect(await stillOwed(payment.id)).toEqual([true])
    })

    it('the same money refunded twice is told once, and only when both are made', async () => {
      const { payment, refundId } = await notMade(2)
      const next = await askAgain(payment.id, 2)
      await begun(next)
      await sent(next, 're_double_2')
      const first = { ref: 're_double_1', amountMinor: 1_000, rf: refundId }
      const second = { ref: 're_double_2', amountMinor: 1_000, rf: next }
      const read = async (...list: Parameters<typeof observe>[1][number][]) => {
        expect(await observe(payment, list)).toMatchObject({ status: 'accepted' })
      }
      // The second is sent, and no list has it yet.
      await read(first)
      expect(await otherAlerts(payment.id)).toEqual([])
      await read(second)
      await read({ ...first, pending: true }, second)
      await read(first, { ...second, pending: true })
      // The app before migration 0108 writes a held one as confirmed too.
      await world.owner.query(
        'update restro.payment_refunds set confirmed_at = now() where id = $1',
        [next],
      )
      await read(first, { ...second, pending: true })
      expect(await otherAlerts(payment.id)).toEqual([])
      for (let reading = 0; reading < 2; reading += 1) await read(first, second)
      expect(await otherAlerts(payment.id)).toEqual([TWICE])
      // One of them failed after all: the guest has the money once.
      await read({ ...first, failed: true }, second)
      expect(await otherAlerts(payment.id)).toEqual([])
    })

    it('another line’s refund does not end it', async () => {
      const { payment, refundId } = await notMade()
      await connected()
      expect(await tap(payment.id, 2)).toMatchObject({ status: 'accepted' })
      expect(await failedIds(payment.id)).toEqual([refundId])
    })

    it('one the provider declines at once stays out; one it listed first and then said failed does not', async () => {
      const { payment, refundId } = await notKnown()
      await step(refundId, 'failed', { code: 'declined' })
      expect((await rowOf(payment.id, refundId)).failed_at).not.toBeNull()
      expect(await failedIds(payment.id)).toEqual([])
      expect(await gotIt(refundId)).toMatchObject({ status: 'refused', code: 'refund_settled' })
      // Listed first, its money is still owed: also where a person had said that it was refunded.
      const other = await notKnown()
      await answer(other.refundId, 'refunded')
      await observe(other.payment, [
        { ref: 're_tonight_3', amountMinor: 1_200, rf: other.refundId, failed: true },
      ])
      expect(await rowsFor('failed', other.payment.id)).toMatchObject([
        { refundId: other.refundId, stornoMade: false, recorded: null, stillOwed: false },
      ])
      expect(await gotIt(other.refundId)).toMatchObject({ status: 'accepted' })
      // And where the provider said that it went through, then that it failed: its word, not the
      // person's "It wasn't refunded" from before.
      const third = await notMade()
      for (const failed of [false, true]) {
        await observe(third.payment, [
          { ref: 're_tonight_4', amountMinor: 1_200, rf: third.refundId, failed },
        ])
      }
      const row = await rowOf(third.payment.id, third.refundId)
      expect([row.failed_at, row.confirmed_at]).not.toContain(null)
      expect(await rowsFor('failed', third.payment.id)).toMatchObject([
        { refundId: third.refundId, stornoMade: false, recorded: null, stillOwed: false },
      ])
      expect(await gotIt(third.refundId)).toMatchObject({ status: 'accepted' })
    })

    it('a waiter does not see it or answer it, the shared tablet sees it, and tips show only to those who read them', async () => {
      const { payment, refundId } = await notMade()
      expect(await rowsFor('failed', payment.id, user(annId))).toBeNull()
      expect(await gotIt(refundId, annId)).toMatchObject({ code: 'permission_denied' })
      // Of the 22.00 taken, 15.00 is a tip: a reader of no tips is shown at most the other 7.00.
      await world.owner.query('update restro.payments set tip_minor = 1500 where id = $1', [
        payment.id,
      ])
      const tablet: ServiceActor = {
        kind: 'user',
        userId: deviceUserId,
        sessionId: deviceSession,
      }
      for (const [actor, amountMinor, tipMinor] of [
        [user(milaId), 1_200, 1_500],
        [user(radaId), 700, 0],
        [tablet, 700, 0],
      ] as const) {
        expect(await rowsFor('failed', payment.id, actor)).toMatchObject([
          { refundId, amountMinor, tipMinor, chargeMinor: 1_200 },
        ])
      }
    })
  })

  describe('money given back before anybody knows of a receipt', () => {
    /** A card charged, the till silent, and the venue gave all of it back at the provider. */
    async function givenBack() {
      const payment = await paid('unconfirmed')
      await observe(payment, [{ ref: `re_${randomUUID()}`, amountMinor: 2_200 }])
      const [row] = await rowsOf(payment.id)
      if (row === undefined) throw new Error('no refund')
      return { payment, refundId: row.id }
    }
    /** The till's receipt turned up: the close is proven. */
    const receiptFound = (paymentId: string) =>
      world.owner.query(
        `update restro.payments set state = 'captured', reason = null, captured_minor = 2200,
                receipt_number = 'R-002290', fiscal_memory_number = 'FM-12345'
          where id = $1`,
        [paymentId],
      )

    it('asks for a storno only if a receipt was printed, and "No receipt was printed" ends it', async () => {
      const { payment, refundId } = await givenBack()
      let now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ storno: true, receiptUnknown: true })
      expect(now.record).toMatchObject({ receiptUnknown: true, noReceiptSaid: null })

      const said = await noReceipt(refundId)
      expect(said).toMatchObject({ status: 'accepted', details: { changed: true } })
      now = await seen(payment.id, refundId)
      expect(now.asks.storno).toBe(false)
      expect(now.record).toMatchObject({ receiptUnknown: true, noReceiptSaid: 'Mila' })
      expect(await storno(refundId)).toMatchObject({ code: 'no_receipt_answered' })
      expect(await noReceipt(refundId, nikolaId)).toMatchObject({ details: { changed: false } })

      // Taken back: asked again.
      expect(
        await run(
          { type: 'payment.no_receipt_undo', refundId, undo: { entry: entryOf(said) } },
          by(milaId),
        ),
      ).toMatchObject({ status: 'accepted' })
      expect((await seen(payment.id, refundId)).asks).toMatchObject({
        storno: true,
        receiptUnknown: true,
      })
      expect(
        (await logOf(payment.id, 'payment.no_receipt')).map((entry) => entry.to_state),
      ).toEqual(['done', 'open'])
    })

    it('a receipt that turns up brings the ordinary storno back, whatever was recorded', async () => {
      const { payment, refundId } = await givenBack()
      await noReceipt(refundId)
      await receiptFound(payment.id)
      const now = await seen(payment.id, refundId)
      expect(now.asks).toMatchObject({ storno: true, receiptUnknown: false })
      expect(now.record).toMatchObject({ receiptUnknown: false, noReceiptSaid: null })
      // What was recorded stays in the row and the Log, and the storno can be recorded.
      expect((await rowOf(payment.id, refundId)).no_receipt_at).not.toBeNull()
      expect(await noReceipt(refundId)).toMatchObject({ code: 'receipt_known' })
      expect(await storno(refundId)).toMatchObject({ details: { changed: true } })
      expect((await seen(payment.id, refundId)).asks.storno).toBe(false)
    })

    it('a storno recorded first: "No receipt was printed" is told so', async () => {
      const { refundId } = await givenBack()
      await storno(refundId)
      expect(await noReceipt(refundId)).toMatchObject({ code: 'storno_answered' })
    })

    it('a payment with its receipt asks for the ordinary storno', async () => {
      const payment = await paid()
      await observe(payment, [{ ref: `re_${randomUUID()}`, amountMinor: 500 }])
      const [row] = await rowsOf(payment.id)
      const now = await seen(payment.id, row?.id as string)
      expect(now.asks).toMatchObject({ storno: true, receiptUnknown: false })
      expect(await noReceipt(row?.id as string)).toMatchObject({ code: 'receipt_known' })
    })

    /** What the refund's alert keeps: its words are made from these, now and when it is sent again. */
    const alertOf = async (paymentId: string) => {
      const { rows } = await world.owner.query<{ details: Record<string, unknown> }>(
        "select details from restro.alerts where kind = 'payment_refunded' and subject_id = $1",
        [paymentId],
      )
      expect(rows).toHaveLength(1)
      return rows[0]?.details ?? {}
    }
    /** A booking's prepayment of 22.00, taken online, with a receipt known or not. */
    async function prepayment(receiptNumber: string | null): Promise<Paid> {
      const id = newId('py')
      const ref = `simpay_${randomUUID().replaceAll('-', '')}`
      const reservationId = newId('rv')
      const day = (await sittingOf(someTable())).day
      await world.owner.query(
        `insert into restro.reservations
           (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
            prepay_minor, prepay_currency, source, actor, job_id)
         values ($1, $2, $3, $4::date, $4::date + time '20:00', 'booking', 'reserved', 4, 'Ivan',
                 2200, 'EUR', 'restro', 'system', 'test-seed')`,
        [reservationId, world.tenantId, world.venueId, day],
      )
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
            amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
            provider_payment_ref, receipt_number, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 2200, 0, 2200, 0, 'EUR',
                 'sim-pay', $7, $8, now(), 'restro', 'system', 'test-seed')`,
        [
          id,
          world.tenantId,
          world.venueId,
          reservationId,
          day,
          createHash('sha256').update(id).digest('hex'),
          ref,
          receiptNumber,
        ],
      )
      return { id, ref, capturedMinor: 2_200 }
    }

    it('the alert keeps that nobody knew of a receipt, and says the same once one turns up', async () => {
      const { payment } = await givenBack()
      expect(await alertOf(payment.id)).toMatchObject({ receiptNotKnown: true })
      await receiptFound(payment.id)
      expect(await alertOf(payment.id)).toMatchObject({ receiptNotKnown: true })
    })

    it('the alert of a payment with its receipt keeps no such thing, whoever made the refund', async () => {
      const own = await paid()
      await tap(own.id)
      const outside = await paid()
      await observe(outside, [{ ref: `re_${randomUUID()}`, amountMinor: 500 }])
      for (const { id } of [own, outside]) {
        expect(await alertOf(id)).not.toHaveProperty('receiptNotKnown')
      }
    })

    it('the Log keeps it too, on the line that closed the alert', async () => {
      const { payment } = await givenBack()
      const { rows } = await world.owner.query<{ id: string }>(
        "select id from restro.alerts where kind = 'payment_refunded' and subject_id = $1",
        [payment.id],
      )
      expect(await run({ type: 'alert.done', alertId: rows[0]?.id }, by(doraId))).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      const log = await readLog(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: user(milaId),
      })
      if (!log.ok) throw new Error(log.code)
      const done = log.page.rows.find((row) => row.kind === 'alert.done')
      expect(done).toMatchObject({
        reason: 'payment_refunded',
        alertSaid: { receiptNotKnown: true },
        // The sentence names the provider too, and the line moved no money.
        providerKind: 'sim-pay',
        paymentId: payment.id,
        amountMinor: null,
      })
    })

    it('so does a booking’s prepayment', async () => {
      const without = await prepayment(null)
      const withOne = await prepayment('R-003290')
      for (const one of [without, withOne]) {
        expect(
          await observe(one, [{ ref: `re_${randomUUID()}`, amountMinor: 2_200 }]),
        ).toMatchObject({ status: 'accepted' })
      }
      expect(await alertOf(without.id)).toMatchObject({
        receiptNotKnown: true,
        reservationId: expect.any(String),
      })
      expect(await alertOf(withOne.id)).not.toHaveProperty('receiptNotKnown')
    })
  })
})
