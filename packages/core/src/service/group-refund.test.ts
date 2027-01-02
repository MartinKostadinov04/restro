// "Not served" on a line of a group payment (#546, D160 §3, 2.15), on a real Postgres as the
// restro_app role: four friends paid 40, 30, 15 and 15 of a €100 bill and a €12 cocktail cannot be
// made, so the four cards get back 4.80, 3.60, 1.80 and 1.80, one refund row per card with its own
// id (its idempotency key) and the staff's actor; a second tap pays no card twice, and the database
// refuses a second live row for a card; each card is "refunded" only from the provider's list of
// that card, the line only once every card is (D72); a card whose refund did not go through is
// tried again with a new row, and the line reads "being sent" meanwhile; once its tries run out while
// the others went back, the line reads "did not go through" for that card's part and staff send only
// that part again (#987 item 2); the night's alarm counts the line once. The line is one storno
// to-do listing its four cards, a failed card's kept in it, and one "Storno done" answers them all
// (#1068); a card of another payment at the same table is neither listed nor refunded. The table is in no linked group: a group payment needs none. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, readPaymentDetail, type ServiceCommand } from './index'
import { stoppedCardsOf } from './payment-because'
import { REFUND_CARD_TRIES } from './payment-refunds'
import { refundsFailed, refundsToDo } from './payment-todos'
import { type PendingRefund, pendingRefunds } from './refund-line'
import { refundKey } from './refund-steps'

describe.skipIf(!hasDatabase)('"Not served" on a group payment (as the restro_app role)', () => {
  let world: ServiceWorld
  let waiterId: string
  let readerId: string
  let managerId: string

  beforeAll(async () => {
    world = await openServiceWorld('group-refund')
    waiterId = await world.addUser('member')
    await world.addStaff(['alerts.answer'], waiterId)
    readerId = await world.addUser('member')
    await world.addStaff(['log.view'], readerId)
    managerId = await world.addUser('member')
    await world.addStaff(['money.follow_up'], managerId)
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

  const user = (userId: string): ServiceActor => ({ kind: 'user', userId, sessionId: 'session-1' })
  const context = (actor: ServiceActor, origin: ServiceContext['origin'] = 'staff') =>
    ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin,
      actor,
      jobId: `group-refund-${randomUUID()}`,
      via: origin === 'staff' ? 'tonight' : 'worker',
    }) as ServiceContext
  const run = async (command: unknown, ctx: ServiceContext) =>
    (await applyService(world.app, command as ServiceCommand, ctx)).result
  const worker = () => context({ kind: 'system' }, 'worker')
  const tap = (paymentId: string, position = 1) =>
    run({ type: 'payment.refund_line', paymentId, position }, context(user(waiterId)))

  interface Card {
    readonly id: string
    readonly ref: string
    readonly capturedMinor: number
  }

  /**
   * A captured group payment of €100 at table `table`: one card per part (with a tip on each if
   * given), line 1 a €12 cocktail, line 2 the rest of the bill.
   */
  async function sharedBill(
    parts: readonly number[],
    options: { table?: number; tip?: number; refunded?: readonly number[] } = {},
  ): Promise<{ id: string; cards: Card[] }> {
    const table = world.tables[options.table ?? 0] as string
    const open = await world.owner.query<{ id: string; day: string }>(
      'select id, service_date::text as day from restro.sittings where table_id = $1 and ended_at is null',
      [table],
    )
    const sitting =
      open.rows[0] ??
      (
        await world.owner.query<{ id: string; day: string }>(
          'select id, service_date::text as day from restro.sittings where id = $1',
          [await world.openSitting(table)],
        )
      ).rows[0]
    if (sitting === undefined) throw new Error('no sitting')
    const shared = parts.reduce((sum, part) => sum + part, 0)
    const tip = options.tip ?? 0
    const total = shared + tip * parts.length
    const id = newId('py')
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          shared_minor, receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured', $7, $8, $9, $8, 0, 'EUR', 'sim-pay',
               $10, 'R-000546', 'FM-12345', now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        table,
        sitting.id,
        sitting.day,
        createHash('sha256').update(id).digest('hex'),
        total,
        tip * parts.length,
        shared,
      ],
    )
    const cards: Card[] = []
    for (const [index, part] of parts.entries()) {
      const hold = newId('ph')
      const ref = `simpay_${randomUUID().replaceAll('-', '')}`
      const refunded = options.refunded?.[index] ?? 0
      await world.owner.query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            captured_minor, refunded_minor, currency, provider_kind, provider_payment_ref, settled_at,
            created_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'captured', $5, $6, $7, $6, $8, 'EUR', 'sim-pay', $9, now(),
                 now() + make_interval(secs => $10), 'restro', 'system', 'test-seed')`,
        [
          hold,
          world.tenantId,
          world.venueId,
          id,
          createHash('sha256').update(hold).digest('hex'),
          part + tip,
          tip,
          refunded,
          ref,
          index,
        ],
      )
      cards.push({ id: hold, ref, capturedMinor: part + tip })
    }
    const lines = [
      { closedMinor: 1_200, name: 'Mojito' },
      { closedMinor: shared - 1_200, name: 'The rest' },
    ]
    for (const [index, line] of lines.entries()) {
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $6, '1', false, 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id, table, index + 1, line.closedMinor, line.name],
      )
    }
    return { id, cards }
  }

  const rowsOf = async (paymentId: string) =>
    (
      await world.owner.query<{
        id: string
        hold_id: string | null
        line_position: number | null
        amount_minor: string
        failed_at: Date | null
        confirmed_at: Date | null
        actor: string
        source: string
      }>(
        // In the cards' order, then oldest first: one tap writes every card's row at one moment.
        `select r.id, r.hold_id, r.line_position, r.amount_minor, r.failed_at, r.confirmed_at,
                r.actor, r.source
           from restro.payment_refunds r
           left join restro.payment_holds h on h.id = r.hold_id
          where r.payment_id = $1
          order by h.created_at, r.seen_at, r.created_at`,
        [paymentId],
      )
    ).rows
  const refundedOf = async (paymentId: string) => {
    const holds = await world.owner.query<{ id: string; refunded_minor: string }>(
      'select id, refunded_minor from restro.payment_holds where payment_id = $1',
      [paymentId],
    )
    const payment = await world.owner.query<{ refunded_minor: string }>(
      'select refunded_minor from restro.payments where id = $1',
      [paymentId],
    )
    return {
      cards: new Map(holds.rows.map((row) => [row.id, Number(row.refunded_minor)])),
      payment: Number(payment.rows[0]?.refunded_minor ?? -1),
    }
  }
  const lineState = async (paymentId: string) => {
    const read = await readPaymentDetail(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: user(readerId),
      paymentId,
    })
    if (!read.ok) throw new Error(read.code)
    return read.detail?.lines.find((line) => line.position === 1)?.refund ?? null
  }
  /** The provider's reading of one card: its refunds as listed. */
  const observe = (
    paymentId: string,
    card: Card,
    refunds: readonly {
      ref: string
      amountMinor: number
      failed?: boolean
      pending?: boolean
      rf?: string
    }[],
  ) =>
    run(
      {
        type: 'payment.observe',
        paymentId,
        providerKind: 'sim-pay',
        providerPaymentRef: card.ref,
        capturedMinor: card.capturedMinor,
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

  it('counts the line once in the night’s alarm, however many cards it went to', async () => {
    // Alone on the night, €12 of €100 is far past 1 %: four rows would be "three refunds or more".
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500], { table: 2 })
    expect(await tap(bill.id)).toMatchObject({ status: 'accepted', details: { cards: 4 } })
    const alarms = await world.owner.query(
      "select id from restro.alerts where venue_id = $1 and kind = 'payment_refund_alarm'",
      [world.venueId],
    )
    expect(alarms.rows).toHaveLength(0)
  })

  it('makes one storno to-do for the line, listing its four cards, answered for all by one storno (#1068)', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500], { table: 3 })
    // Another group payment at the same table: none of its cards is listed or refunded.
    const other = await sharedBill([5_000, 5_000], { table: 3 })
    expect(await tap(bill.id)).toMatchObject({ status: 'accepted', details: { cards: 4 } })
    const todos = async () =>
      (await withTenant(world.app, world.tenantId, (tx) => refundsToDo(tx, world.venueId))).filter(
        (todo) => todo.paymentId === bill.id || todo.paymentId === other.id,
      )
    const [first] = await rowsOf(bill.id)
    expect(await todos()).toEqual([
      expect.objectContaining({
        refundId: first?.id,
        paymentId: bill.id,
        amountMinor: 1_200,
        chargeMinor: 1_200,
        receiptNumber: 'R-000546',
        cards: [
          { card: 1, amountMinor: 480, failed: false, unknown: false },
          { card: 2, amountMinor: 360, failed: false, unknown: false },
          { card: 3, amountMinor: 180, failed: false, unknown: false },
          { card: 4, amountMinor: 180, failed: false, unknown: false },
        ],
      }),
    ])
    expect(await rowsOf(other.id)).toEqual([])
    // The fourth card's refund did not go through: it stays in the line's to-do, marked.
    const fourth = (await rowsOf(bill.id))[3]
    await world.owner.query('update restro.payment_refunds set failed_at = now() where id = $1', [
      fourth?.id,
    ])
    expect(await todos()).toEqual([
      expect.objectContaining({
        refundId: first?.id,
        amountMinor: 1_020,
        cards: [
          { card: 1, amountMinor: 480, failed: false, unknown: false },
          { card: 2, amountMinor: 360, failed: false, unknown: false },
          { card: 3, amountMinor: 180, failed: false, unknown: false },
          { card: 4, amountMinor: 180, failed: true, unknown: false },
        ],
      }),
    ])
    // One "Storno done" answers every card that got money back.
    expect(
      await run({ type: 'payment.storno_done', refundId: first?.id }, context(user(managerId))),
    ).toMatchObject({ status: 'accepted', details: { changed: true, cards: 3 } })
    const stornos = await world.owner.query<{ id: string; storno: boolean }>(
      'select id, storno_at is not null as storno from restro.payment_refunds where payment_id = $1',
      [bill.id],
    )
    expect(stornos.rows.filter((row) => row.storno)).toHaveLength(3)
    expect(stornos.rows.find((row) => row.id === fourth?.id)?.storno).toBe(false)
    expect(await todos()).toEqual([])
    // Told once, answered once: the line's alert is closed.
    const open = await world.owner.query(
      "select id from restro.alerts where kind = 'payment_refunded' and subject_id = $1 and done_at is null",
      [bill.id],
    )
    expect(open.rows).toHaveLength(0)
  })

  it('refunds 4.80, 3.60, 1.80 and 1.80 to the four cards, a row each with the staff’s actor', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    const result = await tap(bill.id)
    expect(result).toMatchObject({
      status: 'accepted',
      details: { amountMinor: 1_200, paymentId: bill.id, cards: 4 },
    })
    const rows = await rowsOf(bill.id)
    expect(rows.map((row) => [row.hold_id, Number(row.amount_minor)])).toEqual([
      [bill.cards[0]?.id, 480],
      [bill.cards[1]?.id, 360],
      [bill.cards[2]?.id, 180],
      [bill.cards[3]?.id, 180],
    ])
    for (const row of rows) {
      expect(row).toMatchObject({ line_position: 1, actor: `user:${waiterId}`, source: 'staff' })
    }
    // Each its own id: each its own idempotency key.
    expect(new Set(rows.map((row) => row.id)).size).toBe(4)
    // Every card's refund is in the Log with the staff member who confirmed it.
    const log = await world.owner.query<{ actor: string; details: Record<string, unknown> }>(
      "select actor, details from restro.log_entries where payment_id = $1 and kind = 'payment.refund_requested' order by seq",
      [bill.id],
    )
    expect(log.rows.map((entry) => entry.details.holdId)).toEqual(bill.cards.map((card) => card.id))
    expect(log.rows.every((entry) => entry.actor === `user:${waiterId}`)).toBe(true)
    // The venue's group is told once, for the line.
    const told = await world.owner.query(
      "select id from restro.alerts where kind = 'payment_refunded' and subject_id = $1",
      [bill.id],
    )
    expect(told.rows).toHaveLength(1)
    expect(await lineState(bill.id)).toMatchObject({ state: 'sending', amountMinor: 1_200 })
  })

  it('pays no card twice: a second tap is refused, and the database refuses a second row', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    expect(await tap(bill.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
    expect(await rowsOf(bill.id)).toHaveLength(4)
    const card = bill.cards[0] as Card
    await expect(
      world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, line_position, hold_id, amount_minor,
            service_date, source, actor, job_id)
         values ($1, $2, $3, $4, 'line', 1, $5, 480, current_date, 'staff', 'system', 'test-seed')`,
        [newId('rf'), world.tenantId, world.venueId, bill.id, card.id],
      ),
    ).rejects.toThrow(/payment_refunds_line_hold_unique/)
    // Nor can a row name a card of another payment.
    const other = await sharedBill([5_000, 5_000])
    await expect(
      world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, line_position, hold_id, amount_minor,
            service_date, source, actor, job_id)
         values ($1, $2, $3, $4, 'line', 2, $5, 480, current_date, 'staff', 'system', 'test-seed')`,
        [newId('rf'), world.tenantId, world.venueId, other.id, card.id],
      ),
    ).rejects.toThrow(/payment_refunds_hold_fk/)
  })

  it('reads "refunded" only once the provider lists every card’s refund (D72)', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    const rows = await rowsOf(bill.id)
    for (const [index, row] of rows.entries()) {
      const sent = await run(
        {
          type: 'payment.refund_sent',
          refundId: row.id,
          outcome: 'sent',
          providerRefundRef: `re_card_${index}`,
        },
        worker(),
      )
      expect(sent).toMatchObject({ status: 'accepted', details: { changed: true } })
    }
    for (const [index, card] of bill.cards.entries()) {
      expect((await lineState(bill.id))?.state).toBe('sending')
      const row = rows[index]
      const read = await observe(bill.id, card, [
        { ref: `re_card_${index}`, amountMinor: Number(row?.amount_minor), rf: row?.id },
      ])
      expect(read).toMatchObject({
        status: 'accepted',
        details: { refundsConfirmed: 1, refundsStray: 0 },
      })
    }
    expect(await lineState(bill.id)).toMatchObject({ state: 'refunded', amountMinor: 1_200 })
    // What each card got back is kept on the card; the payment's is the sum.
    const refunded = await refundedOf(bill.id)
    expect(bill.cards.map((card) => refunded.cards.get(card.id))).toEqual([480, 360, 180, 180])
    expect(refunded.payment).toBe(1_200)
    // The same reading again changes nothing.
    expect(
      await observe(bill.id, bill.cards[0] as Card, [
        { ref: 're_card_0', amountMinor: 480, rf: rows[0]?.id },
      ]),
    ).toMatchObject({ details: { changed: false } })
  })

  it('held by the provider, a line counts once against each card: the other line can still go back (#1398)', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    const rows = await rowsOf(bill.id)
    const reading = (index: number, pending: boolean) =>
      observe(bill.id, bill.cards[index] as Card, [
        {
          ref: `re_held_${index}`,
          amountMinor: Number(rows[index]?.amount_minor),
          rf: rows[index]?.id ?? '',
          pending,
        },
      ])
    for (const [index, row] of rows.entries()) {
      await run(
        {
          type: 'payment.refund_sent',
          refundId: row.id,
          outcome: 'sent',
          providerRefundRef: `re_held_${index}`,
        },
        worker(),
      )
      await reading(index, true)
    }
    expect((await refundedOf(bill.id)).payment).toBe(1_200)
    expect((await lineState(bill.id))?.state).toBe('sending')
    // Three cards made, one still held: the line isn't back yet.
    for (const index of [0, 1, 2]) await reading(index, false)
    expect((await lineState(bill.id))?.state).toBe('sending')
    expect(await tap(bill.id, 2)).toMatchObject({ status: 'accepted' })
    const second = (await rowsOf(bill.id)).filter((row) => !rows.some((one) => one.id === row.id))
    expect(second.reduce((sum, row) => sum + Number(row.amount_minor), 0)).toBe(8_800)
    await reading(3, false)
    expect(await lineState(bill.id)).toMatchObject({ state: 'refunded', amountMinor: 1_200 })
  })

  it('held by the provider, one line’s refund is not taken off the card twice for the next line’s (#1398)', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    const card = bill.cards[3] as Card
    const ofCard = async () => (await rowsOf(bill.id)).filter((row) => row.hold_id === card.id)
    const [held] = await ofCard()
    await run(
      {
        type: 'payment.refund_sent',
        refundId: held?.id ?? '',
        outcome: 'sent',
        providerRefundRef: 're_first_line',
      },
      worker(),
    )
    await observe(bill.id, card, [
      { ref: 're_first_line', amountMinor: 180, rf: held?.id ?? '', pending: true },
    ])
    await tap(bill.id, 2)
    const second = (await ofCard()).find((row) => row.id !== held?.id)
    expect(second?.amount_minor).toBe('1320')

    // What the worker checks before it sends: the card's listed total holds the first one already.
    const waiting: PendingRefund[] = []
    for await (const entry of pendingRefunds(world.app)) {
      if ('refund' in entry && entry.refund.refundId === second?.id) waiting.push(entry.refund)
    }
    expect(waiting).toMatchObject([{ refundedMinor: 180, unsentMinor: 1_320 }])

    // And its next try asks for as much again, not for less.
    await run(
      {
        type: 'payment.refund_sent',
        refundId: second?.id ?? '',
        outcome: 'failed',
        code: 'declined',
      },
      worker(),
    )
    expect((await ofCard()).map((row) => [row.amount_minor, row.failed_at !== null])).toEqual([
      ['180', false],
      ['1320', true],
      ['1320', false],
    ])
  })

  it('"Paid twice" on a group payment closes with the last card’s refund, and comes back where one fails (#1398)', async () => {
    const bill = await sharedBill([6_000, 4_000])
    await world.owner.query(
      "update restro.payments set state = 'unconfirmed', reason = 'paid_twice' where id = $1",
      [bill.id],
    )
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, details, source, actor,
          job_id)
       select $2, tenant_id, venue_id, service_date, 'payment_unconfirmed', 'venue', id,
              '{"ownTable":true,"paidTwice":true}'::jsonb, 'restro', 'system', 'test-seed'
         from restro.payments where id = $1`,
      [bill.id, newId('al')],
    )
    // An earlier question about the payment, answered: it is not "Paid twice", and stays closed.
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, details, done_at, source,
          actor, job_id)
       select $2, tenant_id, venue_id, service_date, 'payment_unconfirmed', 'venue', id,
              '{"ownTable":true}'::jsonb, now(), 'restro', 'system', 'test-seed'
         from restro.payments where id = $1`,
      [bill.id, newId('al')],
    )
    const open = async () =>
      (
        await world.owner.query<{ open: boolean }>(
          `select done_at is null as open from restro.alerts
            where subject_id = $1 and kind = 'payment_unconfirmed'
            order by details ? 'paidTwice' desc`,
          [bill.id],
        )
      ).rows.map((row) => row.open)
    const [first, second] = bill.cards as [Card, Card]
    await observe(bill.id, first, [{ ref: 're_twice_1', amountMinor: 6_000 }])
    expect(await open()).toEqual([true, false])
    await observe(bill.id, second, [{ ref: 're_twice_2', amountMinor: 4_000, pending: true }])
    expect(await open()).toEqual([false, false])
    for (const _again of [1, 2]) {
      await observe(bill.id, second, [{ ref: 're_twice_2', amountMinor: 4_000, failed: true }])
      expect(await open()).toEqual([true, false])
    }
  })

  it('a card’s refund that runs out of tries while the others went back ends the line, and only that part is sent again', async () => {
    // Replaces the test that pinned the line "being sent" for good once a card ran out of tries
    // (#987 item 2).
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    const failing = bill.cards[1] as Card
    const failCard = async () => {
      const live = (await rowsOf(bill.id)).find(
        (row) => row.hold_id === failing.id && row.failed_at === null,
      )
      if (live === undefined) return null
      return run(
        { type: 'payment.refund_sent', refundId: live.id, outcome: 'failed', code: 'declined' },
        worker(),
      )
    }
    /** The provider takes one card's live refund and lists it back: confirmed, as D72 asks. */
    const sendAndConfirm = async (card: Card, index: number) => {
      const live = (await rowsOf(bill.id)).find(
        (row) => row.hold_id === card.id && row.failed_at === null && row.confirmed_at === null,
      )
      if (live === undefined) throw new Error('no live row')
      await run(
        {
          type: 'payment.refund_sent',
          refundId: live.id,
          outcome: 'sent',
          providerRefundRef: `re_card_${index}`,
        },
        worker(),
      )
      expect(
        await observe(bill.id, card, [
          { ref: `re_card_${index}`, amountMinor: Number(live.amount_minor), rf: live.id },
        ]),
      ).toMatchObject({ status: 'accepted', details: { refundsConfirmed: 1 } })
      return live
    }

    expect(await failCard()).toMatchObject({ status: 'accepted', details: { changed: true } })
    let card = (await rowsOf(bill.id)).filter((row) => row.hold_id === failing.id)
    // The failed row paid nothing; a new row, its own id and key, is the retry, for the same 3.60.
    expect(card.map((row) => [Number(row.amount_minor), row.failed_at === null])).toEqual([
      [360, false],
      [360, true],
    ])
    expect(card[1]?.actor).toBe('system')
    expect((await lineState(bill.id))?.state).toBe('sending')

    // The other three cards get theirs back, and the refused card's tries run out.
    for (const index of [0, 2, 3]) await sendAndConfirm(bill.cards[index] as Card, index)
    expect((await lineState(bill.id))?.state).toBe('sending')
    for (let tries = 2; tries <= REFUND_CARD_TRIES; tries += 1) await failCard()
    card = (await rowsOf(bill.id)).filter((row) => row.hold_id === failing.id)
    // Its tries ran out: no row stands for that card, and none is made again by itself.
    expect(card).toHaveLength(REFUND_CARD_TRIES)
    expect(card.every((row) => row.failed_at !== null)).toBe(true)
    // The line is final: 3.60 of that card did not go through, 8.40 went back to the others.
    expect(await lineState(bill.id)).toMatchObject({
      state: 'failed',
      amountMinor: 360,
      refundedMinor: 840,
    })
    // The venue's group's alert stays while other cards' refunds stand.
    const open = await world.owner.query(
      "select id from restro.alerts where kind = 'payment_refunded' and subject_id = $1 and done_at is null",
      [bill.id],
    )
    expect(open.rows).toHaveLength(1)

    // Staff send it again: only that card's 3.60, a new row with its own id (its own key) and the
    // staff's actor; no other card gets a row, and none is paid twice.
    const before = await rowsOf(bill.id)
    const again = await tap(bill.id)
    expect(again).toMatchObject({
      status: 'accepted',
      details: { amountMinor: 360, paymentId: bill.id, cards: 1, resent: true },
    })
    const after = await rowsOf(bill.id)
    const added = after.filter((row) => !before.some((old) => old.id === row.id))
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({
      hold_id: failing.id,
      line_position: 1,
      amount_minor: '360',
      failed_at: null,
      actor: `user:${waiterId}`,
      source: 'staff',
    })
    expect(before.some((row) => row.id === added[0]?.id)).toBe(false)
    const log = await world.owner.query<{
      reason: string | null
      details: Record<string, unknown>
    }>(
      "select reason, details from restro.log_entries where payment_id = $1 and kind = 'payment.refund_requested' order by seq desc limit 1",
      [bill.id],
    )
    expect(log.rows[0]).toMatchObject({
      reason: 'resend',
      details: { refundId: added[0]?.id, holdId: failing.id, amountMinor: 360 },
    })
    expect(await lineState(bill.id)).toMatchObject({ state: 'sending', amountMinor: 1_200 })
    // While it is on its way, a tap sends nothing.
    expect(await tap(bill.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
    expect(await rowsOf(bill.id)).toHaveLength(after.length)

    // It goes through: the line is refunded, each card exactly its part, none above its charge.
    await sendAndConfirm(failing, 1)
    expect(await lineState(bill.id)).toMatchObject({
      state: 'refunded',
      amountMinor: 1_200,
      refundedMinor: 1_200,
    })
    const refunded = await refundedOf(bill.id)
    expect(bill.cards.map((one) => refunded.cards.get(one.id))).toEqual([480, 360, 180, 180])
    expect(refunded.payment).toBe(1_200)
    expect(await tap(bill.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
  })

  it.each([
    ['one card’s part', 1],
    ['every card’s part', 2],
  ])(
    'nobody is told any longer that a refund failed once the line is sent again: %s (#1412)',
    async (_, failing) => {
      const bill = await sharedBill([6_000, 4_000])
      await tap(bill.id)
      for (const [index, card] of bill.cards.entries()) {
        const fails = index < failing
        const listed: { ref: string; amountMinor: number; rf: string; failed: boolean }[] = []
        for (let tries = 1; tries <= (fails ? REFUND_CARD_TRIES : 1); tries += 1) {
          const live = (await rowsOf(bill.id)).find(
            (row) => row.hold_id === card.id && row.failed_at === null,
          )
          if (live === undefined) break
          const ref = `re_${live.id}`
          await run(
            {
              type: 'payment.refund_sent',
              refundId: live.id,
              outcome: 'sent',
              providerRefundRef: ref,
            },
            worker(),
          )
          const one = { ref, amountMinor: Number(live.amount_minor), rf: live.id, failed: false }
          await observe(bill.id, card, [...listed, one])
          listed.push({ ...one, failed: fails })
          if (fails) await observe(bill.id, card, listed)
        }
      }
      const open = async () =>
        (
          await world.owner.query(
            `select id from restro.alerts where kind = 'payment_refund_failed'
                and subject_id = $1 and done_at is null`,
            [bill.id],
          )
        ).rows
      expect(await open()).toHaveLength(failing)
      expect(await tap(bill.id)).toMatchObject({ status: 'accepted', details: { cards: failing } })
      expect(await open()).toEqual([])
    },
  )

  it('keeps every card’s refund shut to a second try while nobody knows how one card’s ended (#1290)', async () => {
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500])
    await tap(bill.id)
    const [lost, failing, ...rest] = await rowsOf(bill.id)
    if (lost === undefined || failing === undefined) throw new Error('no rows')
    const owner = (text: string, id: string) => world.owner.query(text, [id])
    // The first card's call had no answer and Restro was removed; the second card's was refused.
    await owner('update restro.payment_refunds set unknown_at = now() where id = $1', lost.id)
    await owner('update restro.payment_refunds set failed_at = now() where id = $1', failing.id)
    for (const row of rest) {
      await owner(
        "update restro.payment_refunds set provider_refund_ref = 're_' || id, confirmed_at = now() where id = $1",
        row.id,
      )
    }
    const before = (await rowsOf(bill.id)).map((row) => row.id)
    expect(await tap(bill.id)).toMatchObject({ status: 'refused' })
    expect(await rowsOf(bill.id)).toHaveLength(before.length)

    // Recorded as refunded: the card that did fail can be sent again, and only that one.
    await owner(
      `update restro.payment_refunds set answer = 'refunded', answered_at = now(),
              answered_by = 'staff:sm_1' where id = $1`,
      lost.id,
    )
    expect(await tap(bill.id)).toMatchObject({ status: 'accepted', details: { cards: 1 } })
    const added = (await rowsOf(bill.id)).filter((row) => !before.includes(row.id))
    expect(added.map((row) => [row.hold_id, row.amount_minor])).toEqual([
      [failing.hold_id, failing.amount_minor],
    ])
  })

  it('never gives a card back more than it was charged less what it already got back', async () => {
    // The card that paid 40 already got 39.90 back in the venue's dashboard: 10 cents of room.
    const bill = await sharedBill([4_000, 3_000, 1_500, 1_500], { refunded: [3_990] })
    await tap(bill.id)
    const rows = await rowsOf(bill.id)
    const amounts = rows.map((row) => Number(row.amount_minor))
    expect(amounts[0]).toBe(10)
    expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(1_200)
    // Tips are charged but not weighed: each card's share is of what it paid of the bill.
    const tipped = await sharedBill([4_000, 3_000, 1_500, 1_500], { tip: 500 })
    await tap(tipped.id)
    expect((await rowsOf(tipped.id)).map((row) => Number(row.amount_minor))).toEqual([
      480, 360, 180, 180,
    ])
  })

  it('leaves out a card that was let go and charged all the same (#1290)', async () => {
    const bill = await sharedBill([5_000, 5_000])
    const paying = bill.cards[0] as Card
    // Its guest took their part back, the provider charged it late, and it is given back whole.
    const letGo: Card = { id: newId('ph'), ref: 'simpay_let_go', capturedMinor: 2_000 }
    await world.owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor, tip_minor,
          captured_minor, refunded_minor, currency, provider_kind, provider_payment_ref, settled_at,
          created_at, source, actor, job_id)
       select $1, tenant_id, venue_id, payment_id, state, 'withdrawn', $2, 2000, 0,
              2000, 0, currency, provider_kind, $3, settled_at, created_at, source, actor, job_id
         from restro.payment_holds where id = $4`,
      [letGo.id, createHash('sha256').update(letGo.id).digest('hex'), letGo.ref, paying.id],
    )
    // A dish is refunded to the cards that paid the bill, never to that one.
    expect(await tap(bill.id)).toMatchObject({ status: 'accepted', details: { cards: 2 } })
    expect((await rowsOf(bill.id)).map((row) => [row.hold_id, Number(row.amount_minor)])).toEqual(
      bill.cards.map((card) => [card.id, 600]),
    )
    // Money it got back is no refund of the bill.
    const charged = async () =>
      (
        await withTenant(world.app, world.tenantId, (tx) =>
          stoppedCardsOf(tx, world.venueId, [bill.id], true),
        )
      )
        .get(bill.id)
        ?.map((card) => card.state) ?? []
    expect(await charged()).toEqual(['captured'])
    // The provider holds its refund (#1398): the card still reads as charged.
    expect(
      await observe(bill.id, letGo, [{ ref: 're_let_go', amountMinor: 2_000, pending: true }]),
    ).toMatchObject({ status: 'accepted' })
    expect((await refundedOf(bill.id)).cards.get(letGo.id)).toBe(2_000)
    expect(await charged()).toEqual(['captured'])
    expect(await observe(bill.id, letGo, [{ ref: 're_let_go', amountMinor: 2_000 }])).toMatchObject(
      { status: 'accepted' },
    )
    expect(await charged()).toEqual([])
    const refunded = await refundedOf(bill.id)
    expect(refunded.cards.get(letGo.id)).toBe(2_000)
    expect(refunded.payment).toBe(0)
  })

  it('records the venue’s own refund of one card on that card, and refuses a dispute it cannot keep', async () => {
    const bill = await sharedBill([5_000, 5_000])
    const card = bill.cards[1] as Card
    expect(await observe(bill.id, card, [{ ref: 're_dashboard', amountMinor: 700 }])).toMatchObject(
      { status: 'accepted', details: { refundsAdded: 1 } },
    )
    const rows = await rowsOf(bill.id)
    expect(rows).toMatchObject([{ hold_id: card.id, line_position: null }])
    const refunded = await refundedOf(bill.id)
    expect(refunded.cards.get(card.id)).toBe(700)
    expect(refunded.payment).toBe(700)
    // A reading of a provider payment that is none of this payment's cards changes nothing.
    expect(
      await observe(bill.id, { ...card, ref: 'simpay_not_ours' }, [
        { ref: 're_x', amountMinor: 1 },
      ]),
    ).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
    expect(
      await run(
        {
          type: 'payment.observe',
          paymentId: bill.id,
          providerKind: 'sim-pay',
          providerPaymentRef: card.ref,
          capturedMinor: card.capturedMinor,
          refunds: null,
          dispute: 'open',
          disputeDueAt: null,
        },
        worker(),
      ),
    ).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
  })

  describe('a card’s refund whose result nobody knows (#1290)', () => {
    /** The venue's payment account as it is while Restro has its access, or once it was removed. */
    const access = (has: boolean) =>
      world.owner.query(
        'update restro.payment_accounts set state = $2, checks = $3::jsonb where venue_id = $1',
        [
          world.venueId,
          has ? 'connected' : 'lost_access',
          JSON.stringify(has ? {} : { lostReason: 'access_removed' }),
        ],
      )
    /** Called with no answer, then Restro was removed: nobody knows whether it was made. */
    async function nobodyKnows(refundId: string) {
      const step = (outcome: string) =>
        run(
          {
            type: 'payment.refund_sent',
            refundId,
            outcome,
            idempotencyKey: refundKey(refundId, 0),
          },
          worker(),
        )
      await step('attempting')
      await step('unanswered')
      await access(false)
      try {
        expect(await step('unread')).toMatchObject({ details: { unknown: true } })
      } finally {
        await access(true)
      }
    }
    /** A line of €12 asked back on two cards, €6 each. */
    async function asked() {
      const bill = await sharedBill([5_000, 5_000])
      await tap(bill.id)
      const [first, second] = await rowsOf(bill.id)
      const [one, two] = bill.cards
      if (!first || !second || !one || !two) throw new Error('no rows')
      return { bill, first, second, one, two }
    }
    /** A share that ended before its close, its one charged card's whole refund ended as failed. */
    async function wholeCard(unknown: boolean) {
      const bill = await sharedBill([5_000, 5_000])
      const card = bill.cards[0] as Card
      await world.owner.query(
        `update restro.payments
            set state = 'isolated', reason = 'share_refunded', captured_minor = null,
                settled_at = null,
                provider_account_ref =
                  (select account_ref from restro.payment_accounts where venue_id = $2)
          where id = $1`,
        [bill.id, world.venueId],
      )
      await world.owner.query(
        `update restro.payment_holds
            set state = 'released', captured_minor = null where id = $1`,
        [bill.cards[1]?.id],
      )
      const refundId = newId('rf')
      await world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, hold_id, amount_minor, seen_at,
            service_date, unknown_at, source, actor, job_id)
         select $1, tenant_id, venue_id, id, 'share_ended', $3, 5000, now(), service_date,
                case when $4 then now() end, 'restro', 'system', 'test-seed'
           from restro.payments where id = $2`,
        [refundId, bill.id, card.id, unknown],
      )
      return { bill, card, refundId }
    }

    // The same end of the payment, once with a refund known to have failed: only that one is asked
    // for again.
    it.each([
      ['nobody knew it, and a person recorded that it wasn’t refunded', true, 1],
      ['the provider refused it', false, 2],
    ])('a whole card’s, when the payment ends for good (%s)', async (_, unknown, rows) => {
      const { bill, refundId } = await wholeCard(unknown)
      if (unknown) {
        expect(
          await run(
            { type: 'payment.refund_answer', refundId, answer: 'not_refunded' },
            context(user(managerId)),
          ),
        ).toMatchObject({ status: 'accepted' })
      } else {
        await world.owner.query(
          'update restro.payment_refunds set failed_at = now() where id = $1',
          [refundId],
        )
      }
      await access(false)
      try {
        expect(
          await run({ type: 'payment.account_gone', paymentId: bill.id }, worker()),
        ).toMatchObject({ status: 'accepted', details: { changed: true } })
      } finally {
        await access(true)
      }
      expect(await rowsOf(bill.id)).toHaveLength(rows)
    })

    it('the provider says that it failed after all: neither a card’s part nor a whole card is tried again', async () => {
      const { bill, first, one } = await asked()
      await nobodyKnows(first.id)
      const says = { amountMinor: 600, failed: true, rf: first.id }
      expect(await observe(bill.id, one, [{ ref: 're_part', ...says }])).toMatchObject({
        status: 'accepted',
      })
      const rows = await rowsOf(bill.id)
      expect(rows.find((row) => row.id === first.id)?.failed_at).not.toBeNull()
      expect(rows).toHaveLength(2)

      const whole = await wholeCard(true)
      expect(
        await observe(whole.bill.id, whole.card, [
          { ref: 're_whole', amountMinor: 5_000, failed: true, rf: whole.refundId },
        ]),
      ).toMatchObject({ status: 'accepted' })
      const [row, ...more] = await rowsOf(whole.bill.id)
      expect(row?.failed_at).not.toBeNull()
      expect(more).toEqual([])
    })

    /** Tonight's rows of a payment's refunds that didn't go through. */
    const listedOf = async (paymentId: string) =>
      (
        await withTenant(world.app, world.tenantId, (tx) =>
          refundsFailed(tx, world.venueId, new Date(Date.now() - 86_400_000)),
        )
      )
        .filter((row) => row.paymentId === paymentId)
        .map((row) => row.refundId)
        .sort()
    /** The line's two parts, and a person recorded of each that it wasn't refunded. */
    async function neitherMade() {
      const scene = await asked()
      const both = [scene.first.id, scene.second.id]
      for (const refundId of both) await nobodyKnows(refundId)
      for (const refundId of both) {
        expect(
          await run(
            { type: 'payment.refund_answer', refundId, answer: 'not_refunded' },
            context(user(managerId)),
          ),
        ).toMatchObject({ status: 'accepted' })
      }
      expect(await listedOf(scene.bill.id)).toEqual([...both].sort())
      return scene
    }

    it('the line asked back again, and one card’s part declined at every try: only that card’s row is back', async () => {
      const { bill, first, second, one, two } = await neitherMade()
      expect(await tap(bill.id)).toMatchObject({ status: 'accepted' })
      const live = async (card: Card) =>
        (await rowsOf(bill.id)).find((row) => row.hold_id === card.id && row.failed_at === null)
      expect(await listedOf(bill.id)).toEqual([])
      let tries = 0
      for (let part = await live(two); part !== undefined; part = await live(two)) {
        // Restro tries the part again by itself: it is under way, so nothing is said yet.
        expect(await listedOf(bill.id)).toEqual([])
        await run(
          { type: 'payment.refund_sent', refundId: part.id, outcome: 'failed', code: 'declined' },
          worker(),
        )
        tries += 1
      }
      expect(tries).toBe(2)
      expect(await live(one)).toBeDefined()
      expect(await listedOf(bill.id)).toEqual([second.id])
      const gotIt = (refundId: string) =>
        run({ type: 'payment.refund_failed_seen', refundId }, context(user(managerId)))
      expect(await gotIt(first.id)).toMatchObject({ status: 'refused', code: 'refund_settled' })
      expect(await gotIt(second.id)).toMatchObject({ status: 'accepted' })
      expect(await listedOf(bill.id)).toEqual([])
    })

    it('a line whose storno was made, asked back again: each card’s row ends or stays by its own part', async () => {
      const { bill, first, second, one, two } = await asked()
      expect(
        await run({ type: 'payment.storno_done', refundId: first.id }, context(user(managerId))),
      ).toMatchObject({ status: 'accepted' })
      for (const { id: refundId } of [first, second]) {
        await nobodyKnows(refundId)
        await run(
          { type: 'payment.refund_answer', refundId, answer: 'not_refunded' },
          context(user(managerId)),
        )
      }
      const { rows: withStorno } = await world.owner.query(
        'select id from restro.payment_refunds where payment_id = $1 and storno_at is not null',
        [bill.id],
      )
      expect(withStorno).toHaveLength(2)
      expect(await listedOf(bill.id)).toEqual([first.id, second.id].sort())

      expect(await tap(bill.id)).toMatchObject({ status: 'accepted' })
      expect(await listedOf(bill.id)).toEqual([])
      const live = async (card: Card) =>
        (await rowsOf(bill.id)).find((row) => row.hold_id === card.id && row.failed_at === null)
      for (let part = await live(two); part !== undefined; part = await live(two)) {
        await run(
          { type: 'payment.refund_sent', refundId: part.id, outcome: 'failed', code: 'declined' },
          worker(),
        )
      }
      // The first card's part is still under way; the second card's guest has no money back.
      expect(await live(one)).toBeDefined()
      expect(await listedOf(bill.id)).toEqual([second.id])
      const gotIt = (refundId: string) =>
        run({ type: 'payment.refund_failed_seen', refundId }, context(user(managerId)))
      expect(await gotIt(first.id)).toMatchObject({ status: 'refused', code: 'refund_settled' })
      expect(await gotIt(second.id)).toMatchObject({ status: 'accepted' })
      expect(await listedOf(bill.id)).toEqual([])
    })

    it('a whole card’s: "Got it" is taken for the one that Tonight lists, and for no other', async () => {
      const gotIt = (refundId: string) =>
        run({ type: 'payment.refund_failed_seen', refundId }, context(user(managerId)))
      // Its first try failed, and Restro has tries left: nothing is listed.
      const tried = await wholeCard(false)
      await world.owner.query('update restro.payment_refunds set failed_at = now() where id = $1', [
        tried.refundId,
      ])
      expect(await listedOf(tried.bill.id)).toEqual([])
      expect(await gotIt(tried.refundId)).toMatchObject({
        status: 'refused',
        code: 'refund_settled',
      })
      // A person recorded that it wasn’t refunded: nothing sends it again.
      const said = await wholeCard(true)
      await run(
        { type: 'payment.refund_answer', refundId: said.refundId, answer: 'not_refunded' },
        context(user(managerId)),
      )
      expect(await listedOf(said.bill.id)).toEqual([said.refundId])
      expect(await gotIt(said.refundId)).toMatchObject({ status: 'accepted' })
      expect(await listedOf(said.bill.id)).toEqual([])
    })

    it('one card’s money asked back again: the other card’s refund is still on Tonight', async () => {
      const { bill, first, second, two } = await neitherMade()
      const listed = () => listedOf(bill.id)
      // A new refund of the same line, to the second card alone.
      await world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, line_position, hold_id, amount_minor,
            seen_at, service_date, source, actor, job_id)
         select $1, tenant_id, venue_id, payment_id, 'line', line_position, $3, amount_minor,
                now(), service_date, 'restro', 'system', 'test-seed'
           from restro.payment_refunds where id = $2`,
        [newId('rf'), second.id, two.id],
      )
      expect(await listed()).toEqual([first.id])
      const gotIt = (refundId: string) =>
        run({ type: 'payment.refund_failed_seen', refundId }, context(user(managerId)))
      expect(await gotIt(second.id)).toMatchObject({ status: 'refused', code: 'refund_settled' })
      expect(await gotIt(first.id)).toMatchObject({ status: 'accepted' })
      expect(await listed()).toEqual([])
    })

    it('"Storno done" for the other card does not answer for it', async () => {
      const { bill, first, second } = await asked()
      await nobodyKnows(second.id)
      expect(
        await run({ type: 'payment.storno_done', refundId: first.id }, context(user(managerId))),
      ).toMatchObject({ status: 'accepted', details: { changed: true } })
      const stornos = await world.owner.query<{ id: string }>(
        'select id from restro.payment_refunds where payment_id = $1 and storno_at is not null',
        [bill.id],
      )
      expect(stornos.rows).toEqual([{ id: first.id }])
    })

    it('the line’s alert closes once nobody knows any card’s, and not before', async () => {
      const { bill, first, second } = await asked()
      const open = async () =>
        (
          await world.owner.query(
            "select id from restro.alerts where kind = 'payment_refunded' and subject_id = $1 and done_at is null",
            [bill.id],
          )
        ).rows.length
      const before = await open()
      expect(before).toBeGreaterThan(0)
      await nobodyKnows(first.id)
      expect(await open()).toBe(before)
      await nobodyKnows(second.id)
      expect(await open()).toBe(0)
    })

    it('"No receipt was printed" is refused for a card let go: its money was on no receipt', async () => {
      const bill = await sharedBill([5_000, 5_000])
      const letGo = bill.cards[1] as Card
      await world.owner.query(
        "update restro.payment_holds set reason = 'withdrawn' where id = $1",
        [letGo.id],
      )
      await observe(bill.id, letGo, [{ ref: 're_let_go_card', amountMinor: 5_000 }])
      const [row] = await rowsOf(bill.id)
      expect(row).toMatchObject({ hold_id: letGo.id })
      expect(
        await run({ type: 'payment.no_receipt', refundId: row?.id }, context(user(managerId))),
      ).toMatchObject({ status: 'refused', code: 'invalid_command' })
    })
  })

  // One card of a share can be charged, and refunded on the provider's own page, before the payment
  // has a captured amount: another card is still being charged, or the captures never ended well.
  describe('a card refunded before its payment has a captured amount (#1290)', () => {
    /** A share with one card charged for €50, the other not charged yet, in `state`. */
    async function notAllCharged(state: string, reason: string | null) {
      const bill = await sharedBill([5_000, 5_000])
      const [charged, other] = bill.cards as [Card, Card]
      const settled = ['unconfirmed', 'capture_failed'].includes(state)
      await world.owner.query(
        `update restro.payments
            set state = $2, reason = $3, captured_minor = null,
                settled_at = case when $4 then now() end
          where id = $1`,
        [bill.id, state, reason, settled],
      )
      await world.owner.query(
        `update restro.payment_holds
            set state = 'held', captured_minor = null, settled_at = null where id = $1`,
        [other.id],
      )
      return { id: bill.id, charged }
    }
    const refundAlerts = async (paymentId: string) =>
      (
        await world.owner.query<{ details: { refundId?: string; amountMinor?: number } }>(
          `select details from restro.alerts
            where venue_id = $1 and kind = 'payment_refunded' and subject_id = $2`,
          [world.venueId, paymentId],
        )
      ).rows.map((row) => row.details)

    it.each([
      ['checked', 'share_short'],
      ['closed', null],
      ['unconfirmed', 'close_refused'],
      ['capture_failed', 'capture_refused'],
    ])('while it is %s: recorded at once, on the card, once', async (state, reason) => {
      const { id, charged } = await notAllCharged(state, reason)
      const listed = [{ ref: `re_early_${state}`, amountMinor: 700 }]
      expect(await observe(id, charged, listed)).toMatchObject({
        status: 'accepted',
        details: { refundsAdded: 1 },
      })
      const rows = await rowsOf(id)
      expect(rows).toMatchObject([
        { hold_id: charged.id, line_position: null, amount_minor: '700' },
      ])
      // The payment took nothing yet, so nothing of it went back yet: the card carries the amount.
      const refunded = await refundedOf(id)
      expect(refunded.cards.get(charged.id)).toBe(700)
      expect(refunded.payment).toBe(0)
      expect(await refundAlerts(id)).toMatchObject([{ refundId: rows[0]?.id }])
      // Read again, nothing is added.
      expect(await observe(id, charged, listed)).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect(await rowsOf(id)).toHaveLength(1)
      expect(await refundAlerts(id)).toHaveLength(1)
    })

    it('one made with Restro’s key that Restro never asked for switches refunds off at once', async () => {
      const routeOff = async () =>
        (
          await world.owner.query<{ off: boolean }>(
            'select refund_route_off_at is not null as off from restro.payment_accounts where venue_id = $1',
            [world.venueId],
          )
        ).rows[0]?.off
      expect(await routeOff()).toBe(false)
      const { id, charged } = await notAllCharged('checked', 'share_short')
      try {
        expect(
          await observe(id, charged, [
            { ref: 're_early_stray', amountMinor: 900, rf: newId('rf') },
          ]),
        ).toMatchObject({ status: 'accepted', details: { refundsStray: 1 } })
        expect(await routeOff()).toBe(true)
        const told = await world.owner.query(
          `select 1 from restro.alerts
            where venue_id = $1 and kind = 'payment_refund_route_off' and subject_id = $2`,
          [world.venueId, id],
        )
        expect(told.rows).toHaveLength(1)
        expect(await refundAlerts(id)).toHaveLength(1)
      } finally {
        await world.owner.query(
          'update restro.payment_accounts set refund_route_off_at = null, refund_route_off_reason = null where venue_id = $1',
          [world.venueId],
        )
      }
    })
  })
})
