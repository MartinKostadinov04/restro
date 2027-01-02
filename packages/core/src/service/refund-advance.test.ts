// "Not served" on a bill that took a party's prepayment off (D181 "Refunds on a bill that used the
// credit", #683), on a real Postgres as the restro_app role. Ivan's bill is €210, the credit took off
// €200 and his card paid €10; the €30 bottle cannot be served, so €30 goes back: €10 to his card and
// €20 to the booking's prepayment, each its own pre-written refund row with its own id (the
// idempotency key and stamp) and the staff's actor, both through the worker's one step (D148). The
// prepayment's provider reading names its row by the stamp: no stray stop, no "refunded while
// deducted" alert, and the party's credit counts the money once. A refund outside Restro on the
// prepayment still tells the owners, and one with Restro's stamp and no row still stops the route.
// Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import {
  applyService,
  type PendingRefund,
  pendingRefunds,
  readPaymentDetail,
  refundBoundsProblem,
  type ServiceCommand,
} from './index'
import { REFUND_CARD_TRIES } from './payment-refunds'
import { refundsToDo } from './payment-todos'
import { deductedMinorOf, prepaidCreditMinor, readMoney } from './reservations/money'

describe.skipIf(!hasDatabase)(
  '"Not served" on a bill that used the prepayment (as restro_app)',
  () => {
    let world: ServiceWorld
    let waiterId: string
    let readerId: string

    beforeAll(async () => {
      world = await openServiceWorld('refund-advance')
      waiterId = await world.addUser('member')
      await world.addStaff(['alerts.answer'], waiterId)
      readerId = await world.addUser('member')
      await world.addStaff(['log.view'], readerId)
      await account()
    })
    afterAll(async () => {
      await world?.close()
    })

    /** The venue's payment account, with Restro's refunds on. */
    async function account(): Promise<void> {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      await world.owner.query(
        `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
      )
    }

    const user = (userId: string): ServiceActor => ({
      kind: 'user',
      userId,
      sessionId: 'session-1',
    })
    const context = (actor: ServiceActor, origin: ServiceContext['origin'] = 'staff') =>
      ({
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin,
        actor,
        jobId: `refund-advance-${randomUUID()}`,
        via: origin === 'staff' ? 'tonight' : 'worker',
      }) as ServiceContext
    const run = async (command: unknown, ctx: ServiceContext) =>
      (await applyService(world.app, command as ServiceCommand, ctx)).result
    const worker = () => context({ kind: 'system' }, 'worker')
    const tap = (paymentId: string, position = 1) =>
      run({ type: 'payment.refund_line', paymentId, position }, context(user(waiterId)))
    const sent = (refundId: string, ref: string) =>
      run(
        { type: 'payment.refund_sent', refundId, outcome: 'sent', providerRefundRef: ref },
        worker(),
      )
    const failed = (refundId: string) =>
      run(
        {
          type: 'payment.refund_sent',
          refundId,
          outcome: 'failed',
          code: 'amount_above_remaining',
        },
        worker(),
      )

    interface Paid {
      readonly id: string
      readonly ref: string
      readonly capturedMinor: number
    }
    interface Advanced {
      readonly bill: Paid
      readonly cards: readonly (Paid & { readonly holdId: string })[]
      readonly prepayment: Paid
      readonly reservationId: string
      readonly table: string
    }

    /**
     * A booking whose €200 came online, taken off a bill at table `table` whose lines the POS closed
     * for `lines`: the card paid the lines less the advance, plus `tip`. `shared` makes it a group
     * payment, one card per part of what was left to pay. `prepaymentRefunded` is what the venue
     * already gave back of the prepayment in its dashboard.
     */
    async function advanced(
      options: {
        table?: number
        lines?: readonly number[]
        advance?: number
        tip?: number
        shared?: readonly number[]
        prepaymentRefunded?: number
      } = {},
    ): Promise<Advanced> {
      const lines = options.lines ?? [3_000, 18_000]
      const advance = options.advance ?? 20_000
      const tip = options.tip ?? 0
      const table = world.tables[(options.table ?? 0) % world.tables.length] as string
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

      const reservationId = newId('rv')
      await world.owner.query(
        `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          prepay_minor, prepay_currency, source, actor, job_id)
       values ($1, $2, $3, $4::date, $4::date + time '20:00', 'booking', 'reserved', 4, 'Ivan',
               20000, 'EUR', 'restro', 'system', 'test-seed')`,
        [reservationId, world.tenantId, world.venueId, sitting.day],
      )
      const prepaymentId = newId('py')
      const prepaymentRef = `simpay_${randomUUID().replaceAll('-', '')}`
      await world.owner.query(
        `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, receipt_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 20000, 0, 20000, $7, 'EUR',
               'sim-pay', $8, 'R-000181', now(), 'guest', 'guest', 'test-seed')`,
        [
          prepaymentId,
          world.tenantId,
          world.venueId,
          reservationId,
          sitting.day,
          createHash('sha256').update(prepaymentId).digest('hex'),
          options.prepaymentRefunded ?? 0,
          prepaymentRef,
        ],
      )
      await world.owner.query(
        `update restro.reservations
          set prepay_method = 'online', prepay_payment_id = $2, prepay_state = 'taken'
        where id = $1`,
        [reservationId, prepaymentId],
      )

      const owed = lines.reduce((sum, line) => sum + line, 0) - advance
      const shared = options.shared
      const billId = newId('py')
      const billRef = `simpay_${randomUUID().replaceAll('-', '')}`
      const tips = shared === undefined ? tip : 0
      await world.owner.query(
        `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, advance_minor, advance_reservation_id, captured_minor,
          refunded_minor, currency, provider_kind, provider_payment_ref, shared_minor,
          receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured', $7, $8, $9, $10, $11, $8, 0,
               'EUR', 'sim-pay', $12, $13, 'R-000210', 'FM-12345', now(), 'restro', 'system',
               'test-seed')`,
        [
          billId,
          world.tenantId,
          world.venueId,
          table,
          sitting.id,
          sitting.day,
          createHash('sha256').update(billId).digest('hex'),
          owed + tips,
          tips,
          advance,
          reservationId,
          shared === undefined ? billRef : null,
          shared === undefined ? null : owed,
        ],
      )
      const cards: (Paid & { holdId: string })[] = []
      for (const [index, part] of (shared ?? []).entries()) {
        const hold = newId('ph')
        const ref = `simpay_${randomUUID().replaceAll('-', '')}`
        await world.owner.query(
          `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            captured_minor, refunded_minor, currency, provider_kind, provider_payment_ref, settled_at,
            created_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'captured', $5, $6, 0, $6, 0, 'EUR', 'sim-pay', $7, now(),
                 now() + make_interval(secs => $8), 'restro', 'system', 'test-seed')`,
          [
            hold,
            world.tenantId,
            world.venueId,
            billId,
            createHash('sha256').update(hold).digest('hex'),
            part,
            ref,
            index,
          ],
        )
        cards.push({ id: billId, holdId: hold, ref, capturedMinor: part })
      }
      for (const [index, closed] of lines.entries()) {
        await world.owner.query(
          `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $6, '1', false, 'restro', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, billId, table, index + 1, closed, `Line ${index + 1}`],
        )
      }
      return {
        bill: { id: billId, ref: billRef, capturedMinor: owed + tips },
        cards,
        prepayment: { id: prepaymentId, ref: prepaymentRef, capturedMinor: 20_000 },
        reservationId,
        table,
      }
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
          origin: string
          actor: string
          source: string
        }>(
          `select r.id, r.hold_id, r.line_position, r.amount_minor, r.failed_at, r.confirmed_at,
                r.origin, r.actor, r.source
           from restro.payment_refunds r
           left join restro.payment_holds h on h.id = r.hold_id
          where r.payment_id = $1
          order by h.created_at nulls first, r.seen_at, r.created_at`,
          [paymentId],
        )
      ).rows
    const logOf = async (paymentId: string, kind: string) =>
      (
        await world.owner.query<{
          actor: string
          table_id: string | null
          to_state: string | null
          reason: string | null
          details: Record<string, unknown>
        }>(
          `select actor, table_id, to_state, reason, details from restro.log_entries
          where payment_id = $1 and kind = $2 order by seq`,
          [paymentId, kind],
        )
      ).rows
    const moneyLog = async (reservationId: string) =>
      (
        await world.owner.query<{ to_state: string | null; reason: string | null }>(
          `select to_state, reason from restro.log_entries
          where reservation_id = $1 and kind = 'reservation.money' order by seq`,
          [reservationId],
        )
      ).rows
    const alertsOf = async (kind: string, subject: string) =>
      (
        await world.owner.query<{ done_at: Date | null; details: Record<string, unknown> }>(
          'select done_at, details from restro.alerts where venue_id = $1 and kind = $2 and subject_id = $3',
          [world.venueId, kind, subject],
        )
      ).rows
    const routeOff = async () =>
      (
        await world.owner.query<{ off: boolean }>(
          'select refund_route_off_at is not null as off from restro.payment_accounts where venue_id = $1',
          [world.venueId],
        )
      ).rows[0]?.off
    /** The party's money as its record and its credit read it. */
    const moneyOf = (reservationId: string) =>
      withTenant(world.app, world.tenantId, async (tx) => {
        const [row] = (
          await world.owner.query<{
            id: string
            prepay_minor: string | null
            prepay_currency: string | null
            prepay_method: string | null
            prepay_return: string
            prepay_state: string
            prepay_payment_id: string | null
          }>(
            `select id, prepay_minor, prepay_currency, prepay_method, prepay_return, prepay_state,
                  prepay_payment_id from restro.reservations where id = $1`,
            [reservationId],
          )
        ).rows
        if (row === undefined) throw new Error('no reservation')
        const money = await readMoney(tx, {
          id: row.id,
          prepayMinor: row.prepay_minor === null ? null : Number(row.prepay_minor),
          prepayCurrency: row.prepay_currency,
          prepayMethod: row.prepay_method,
          prepayReturn: row.prepay_return,
          prepayState: row.prepay_state,
          prepayPaymentId: row.prepay_payment_id,
        })
        const deducted = await deductedMinorOf(tx, reservationId)
        return { money, deducted, credit: prepaidCreditMinor(money, deducted) }
      })
    const lineState = async (paymentId: string, position = 1) => {
      const read = await readPaymentDetail(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: user(readerId),
        paymentId,
      })
      if (!read.ok) throw new Error(read.code)
      return read.detail?.lines.find((line) => line.position === position)?.refund ?? null
    }
    /** The provider's reading of one payment: its refunds as listed. */
    const observe = (
      paid: Paid,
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

    it("gives Ivan's €30 bottle back as €10 to his card and €20 to the booking's, each its own row", async () => {
      const ivan = await advanced()
      const result = await tap(ivan.bill.id)
      expect(result).toMatchObject({
        status: 'accepted',
        details: { amountMinor: 3_000, paymentId: ivan.bill.id, cards: 1, prepaymentMinor: 2_000 },
      })
      const card = await rowsOf(ivan.bill.id)
      const booking = await rowsOf(ivan.prepayment.id)
      expect(card).toMatchObject([
        { origin: 'line', line_position: 1, amount_minor: '1000', hold_id: null, source: 'staff' },
      ])
      expect(booking).toMatchObject([
        { origin: 'line', line_position: 1, amount_minor: '2000', hold_id: null, source: 'staff' },
      ])
      // Each row is its own key; both carry the person who tapped (rule 2).
      expect(card[0]?.id).not.toBe(booking[0]?.id)
      expect(card[0]?.actor).toBe(`user:${waiterId}`)
      expect(booking[0]?.actor).toBe(`user:${waiterId}`)
      // One Log entry per part, both at the bill's table.
      expect(await logOf(ivan.bill.id, 'payment.refund_requested')).toMatchObject([
        { table_id: ivan.table, to_state: 'requested', details: { amountMinor: 1_000, line: 1 } },
      ])
      expect(await logOf(ivan.prepayment.id, 'payment.refund_requested')).toMatchObject([
        {
          table_id: ivan.table,
          to_state: 'requested',
          details: { amountMinor: 2_000, line: 1, billPaymentId: ivan.bill.id },
        },
      ])
      // One alert for the venue's group, about the line, and each part its own storno to-do.
      expect(await alertsOf('payment_refunded', ivan.bill.id)).toHaveLength(1)
      expect(await alertsOf('payment_refunded', ivan.prepayment.id)).toHaveLength(0)
      const todos = await withTenant(world.app, world.tenantId, (tx) =>
        refundsToDo(tx, world.venueId),
      )
      expect(todos.map((todo) => todo.refundId)).toEqual(
        expect.arrayContaining([card[0]?.id, booking[0]?.id]),
      )
      // Once per line: a second tap pays neither card twice.
      expect(await tap(ivan.bill.id)).toMatchObject({ status: 'refused', code: 'refund_already' })
      expect(await rowsOf(ivan.prepayment.id)).toHaveLength(1)

      // The worker finds both, each against the bill's line and night, and its bounds hold.
      const pending: PendingRefund[] = []
      for await (const entry of pendingRefunds(world.app)) {
        if (!('refund' in entry)) continue
        const { refundId } = entry.refund
        if (refundId === card[0]?.id || refundId === booking[0]?.id) pending.push(entry.refund)
      }
      expect(pending).toHaveLength(2)
      const prepaymentPart = pending.find((row) => row.paymentId === ivan.prepayment.id)
      expect(prepaymentPart).toMatchObject({
        providerPaymentRef: ivan.prepayment.ref,
        amountMinor: 2_000,
        capturedMinor: 20_000,
        closedMinor: 3_000,
      })
      for (const row of pending) {
        expect(
          refundBoundsProblem({
            payment: {
              state: row.state,
              providerPaymentRef: row.providerPaymentRef,
              capturedMinor: row.capturedMinor,
              refundedMinor: row.refundedMinor,
              serviceDate: row.serviceDate,
            },
            line: { closedMinor: row.closedMinor, closedQuantity: row.closedQuantity },
            amountMinor: row.amountMinor,
            unsentMinor: Math.max(0, row.unsentMinor - row.amountMinor),
            serviceDate: row.refundServiceDate,
          }),
        ).toBeNull()
      }
    })

    it("reads the booking's part back by its stamp: no stray stop, no alert, and the credit counts it once", async () => {
      const ivan = await advanced({ table: 1 })
      await tap(ivan.bill.id)
      const [card] = await rowsOf(ivan.bill.id)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (card === undefined || booking === undefined) throw new Error('no rows')
      expect(await sent(card.id, 're_card_1')).toMatchObject({ status: 'accepted' })
      expect(await sent(booking.id, 're_booking_1')).toMatchObject({ status: 'accepted' })
      // Sent is not refunded (D72).
      expect(await lineState(ivan.bill.id)).toMatchObject({ state: 'sending', amountMinor: 3_000 })

      expect(
        await observe(ivan.bill, [{ ref: 're_card_1', amountMinor: 1_000, rf: card.id }]),
      ).toMatchObject({ status: 'accepted', details: { refundsConfirmed: 1, refundsStray: 0 } })
      // One part read back: the line still reads being sent.
      expect(await lineState(ivan.bill.id)).toMatchObject({ state: 'sending' })

      const reading = [{ ref: 're_booking_1', amountMinor: 2_000, rf: booking.id }]
      expect(await observe(ivan.prepayment, reading)).toMatchObject({
        status: 'accepted',
        details: { refundsConfirmed: 1, refundsStray: 0, refundsAdded: 0, refundedMinor: 2_000 },
      })
      expect(await lineState(ivan.bill.id)).toMatchObject({ state: 'refunded', amountMinor: 3_000 })
      // Restro's own refund: neither the owners' "refunded while deducted" nor the stray stop.
      expect(await alertsOf('prepayment_refunded_while_deducted', ivan.bill.id)).toHaveLength(0)
      expect(await routeOff()).toBe(false)
      // The money record: €20 of the €200 went back, and the credit counts it once: held 180,
      // deducted 200 less the 20 given back, so nothing left to spend and never below nothing.
      const after = await moneyOf(ivan.reservationId)
      expect(after.money).toMatchObject({ refundedMinor: 2_000, returned: 'none' })
      expect(after.deducted).toBe(18_000)
      expect(after.credit).toBe(0)
      expect(await moneyLog(ivan.reservationId)).toMatchObject([
        { to_state: 'refunded', reason: 'line_refund' },
      ])
      // The same reading again changes nothing, and counts nothing twice.
      expect(await observe(ivan.prepayment, reading)).toMatchObject({ details: { changed: false } })
      expect(await moneyOf(ivan.reservationId)).toMatchObject({ deducted: 18_000, credit: 0 })
      expect(await rowsOf(ivan.prepayment.id)).toHaveLength(1)
    })

    it("held by the provider, the booking's part is gone from the credit, and given back once made (#1398)", async () => {
      const ivan = await advanced({ table: 1 })
      await tap(ivan.bill.id)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (booking === undefined) throw new Error('no row')
      await sent(booking.id, 're_booking_held')
      const reading = { ref: 're_booking_held', amountMinor: 2_000, rf: booking.id }
      await observe(ivan.prepayment, [{ ...reading, pending: true }])
      // Gone from what can be spent: the same money is never given back and taken off a bill too.
      const held = await moneyOf(ivan.reservationId)
      expect(held.money).toMatchObject({ refundedMinor: 2_000, returned: 'none' })
      expect(held.deducted).toBe(18_000)
      expect(held.credit).toBe(0)
      // Nobody reads that it was given back.
      expect(await moneyLog(ivan.reservationId)).toEqual([])
      expect(await alertsOf('prepayment_refunded_while_deducted', ivan.bill.id)).toHaveLength(0)

      await observe(ivan.prepayment, [reading])
      expect(await moneyOf(ivan.reservationId)).toMatchObject({ deducted: 18_000, credit: 0 })
      expect(await moneyLog(ivan.reservationId)).toMatchObject([
        { to_state: 'refunded', reason: 'line_refund' },
      ])
    })

    it('held by the provider, a part counts once against the prepayment and once in the credit (#1398)', async () => {
      const ivan = await advanced({ table: 2, advance: 12_000, lines: [3_000, 10_000] })
      await tap(ivan.bill.id, 1)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (booking === undefined) throw new Error('no row')
      await sent(booking.id, 're_booking_once')
      const before = await moneyOf(ivan.reservationId)
      await observe(ivan.prepayment, [
        { ref: 're_booking_once', amountMinor: 2_000, rf: booking.id, pending: true },
      ])
      // €120 of the €200 was taken off and €20 of that is on its way back: €80 is left to spend.
      expect(before.credit).toBe(8_000)
      expect((await moneyOf(ivan.reservationId)).credit).toBe(8_000)
    })

    it('one refund made and another held, the prepayment counts each once (#1412)', async () => {
      const ivan = await advanced({ table: 3 })
      await tap(ivan.bill.id)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (booking === undefined) throw new Error('no row')
      await sent(booking.id, 're_booking_two')
      const made = { ref: 're_booking_two', amountMinor: 2_000, rf: booking.id }
      await observe(ivan.prepayment, [made])
      const before = await moneyOf(ivan.reservationId)

      const other = { ref: 're_booking_outside', amountMinor: 1_500 }
      for (let reading = 0; reading < 2; reading += 1) {
        await observe(ivan.prepayment, [made, { ...other, pending: true }])
        expect((await moneyOf(ivan.reservationId)).money).toMatchObject({
          refundedMinor: 3_500,
          refundHeldMinor: 1_500,
          returned: 'none',
        })
      }
      // Only the one made is told as given back.
      expect(before.money).toMatchObject({ refundedMinor: 2_000, refundHeldMinor: 0 })
      expect(await moneyLog(ivan.reservationId)).toHaveLength(1)

      await observe(ivan.prepayment, [made, other])
      expect((await moneyOf(ivan.reservationId)).money).toMatchObject({
        refundedMinor: 3_500,
        refundHeldMinor: 0,
      })
      expect(await moneyLog(ivan.reservationId)).toHaveLength(2)
    })

    it('held by the provider, a line counts once against what the prepayment can give back (#1398)', async () => {
      const ivan = await advanced({ table: 5, lines: [11_000, 10_000] })
      await tap(ivan.bill.id, 1)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (booking === undefined) throw new Error('no row')
      await sent(booking.id, 're_booking_room')
      await observe(ivan.prepayment, [
        { ref: 're_booking_room', amountMinor: 10_000, rf: booking.id, pending: true },
      ])
      expect(await tap(ivan.bill.id, 2)).toMatchObject({
        status: 'accepted',
        details: { amountMinor: 10_000, prepaymentMinor: 10_000 },
      })
    })

    it('held and then failed, the part is back in what was taken off, and nothing says it was given back (#1398)', async () => {
      const ivan = await advanced({ table: 1 })
      await tap(ivan.bill.id)
      const [booking] = await rowsOf(ivan.prepayment.id)
      if (booking === undefined) throw new Error('no row')
      await sent(booking.id, 're_booking_failed')
      const reading = { ref: 're_booking_failed', amountMinor: 2_000, rf: booking.id }
      await observe(ivan.prepayment, [{ ...reading, pending: true }])
      await observe(ivan.prepayment, [{ ...reading, failed: true }])
      expect(await moneyOf(ivan.reservationId)).toMatchObject({ deducted: 20_000, credit: 0 })
      expect(await moneyLog(ivan.reservationId)).toEqual([])
    })

    it('still tells the owners of a refund outside Restro, and stops the route for a stamped one with no row', async () => {
      const outside = await advanced({ table: 2 })
      expect(
        await observe(outside.prepayment, [{ ref: 're_dashboard_1', amountMinor: 500 }]),
      ).toMatchObject({ status: 'accepted', details: { refundsAdded: 1, refundsStray: 0 } })
      expect(await alertsOf('prepayment_refunded_while_deducted', outside.bill.id)).toHaveLength(1)
      expect(await moneyLog(outside.reservationId)).toMatchObject([
        { to_state: 'refunded', reason: 'provider_refund' },
      ])
      expect(await routeOff()).toBe(false)

      const stray = await advanced({ table: 3 })
      expect(
        await observe(stray.prepayment, [{ ref: 're_stray_1', amountMinor: 700, rf: newId('rf') }]),
      ).toMatchObject({ status: 'accepted', details: { refundsStray: 1 } })
      expect(await routeOff()).toBe(true)
      expect(await alertsOf('prepayment_refunded_while_deducted', stray.bill.id)).toHaveLength(1)
      await account()
    })

    it('takes the venue’s account before the payment for a stray refund of a payment with no table (#1290)', async () => {
      // As every other step does (`lockAccountRow`): the other way round the two could block each
      // other, and the stop after a stray refund would be lost with the reading.
      const stray = await advanced({ table: 14 })
      const holder = await world.owner.connect()
      try {
        await holder.query('begin')
        const { rows } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
        await holder.query(
          'select 1 from restro.payment_accounts where venue_id = $1 for no key update',
          [world.venueId],
        )
        // The worker reads again after `busy`, which a wait of two seconds ends in on a slow machine.
        const refunds = [{ ref: 're_stray_2', amountMinor: 700, rf: newId('rf') }]
        const reading = (async () => {
          for (;;) {
            const result = await observe(stray.prepayment, refunds)
            if (result.status !== 'refused' || result.code !== 'busy') return result
          }
        })()
        await expect
          .poll(
            async () =>
              (
                await world.owner.query<{ n: number }>(
                  `select count(*)::int as n from pg_stat_activity
                    where $1::int = any(pg_blocking_pids(pid))`,
                  [rows[0]?.pid],
                )
              ).rows[0]?.n,
            { timeout: 20_000 },
          )
          .toBe(1)
        // The reading waits for the account and holds no payment yet.
        await holder.query('select 1 from restro.payments where id = $1 for update nowait', [
          stray.prepayment.id,
        ])
        await holder.query('commit')
        expect(await reading).toMatchObject({ status: 'accepted', details: { refundsStray: 1 } })
        expect(await routeOff()).toBe(true)
      } finally {
        await holder.query('rollback')
        holder.release()
        await account()
      }
    }, 60_000)

    it('takes a second bottle wholly off the prepayment once the card has nothing left', async () => {
      const ivan = await advanced({ table: 4, lines: [3_000, 3_000, 15_000] })
      await tap(ivan.bill.id, 1)
      expect(await tap(ivan.bill.id, 2)).toMatchObject({
        status: 'accepted',
        details: { amountMinor: 3_000, cards: 0, prepaymentMinor: 3_000 },
      })
      expect((await rowsOf(ivan.bill.id)).map((row) => row.amount_minor)).toEqual(['1000'])
      expect(
        (await rowsOf(ivan.prepayment.id)).map((row) => [row.line_position, row.amount_minor]),
      ).toEqual([
        [1, '2000'],
        [2, '3000'],
      ])
      // The line's alert is about the prepayment's row, and names the bill's table.
      const [alert] = await alertsOf('payment_refunded', ivan.prepayment.id)
      expect(alert?.details).toMatchObject({ tableId: ivan.table, paymentId: ivan.prepayment.id })
    })

    it('reads the prepayment given back once lines gave all of it back, a line refund still', async () => {
      const ivan = await advanced({ table: 5, lines: [11_000, 10_000] })
      await tap(ivan.bill.id, 1)
      await tap(ivan.bill.id, 2)
      const booking = await rowsOf(ivan.prepayment.id)
      expect(booking.map((row) => row.amount_minor)).toEqual(['10000', '10000'])
      expect(
        await observe(
          ivan.prepayment,
          booking.map((row, index) => ({
            ref: `re_whole_${index}`,
            amountMinor: Number(row.amount_minor),
            rf: row.id,
          })),
        ),
      ).toMatchObject({ status: 'accepted', details: { refundsConfirmed: 2, refundsStray: 0 } })
      const after = await moneyOf(ivan.reservationId)
      expect(after.money).toMatchObject({ refundedMinor: 20_000, returned: 'given_back' })
      expect(after.deducted).toBe(0)
      expect(after.credit).toBe(0)
      expect(await moneyLog(ivan.reservationId)).toMatchObject([
        { to_state: 'given_back', reason: 'line_refund' },
      ])
      expect(await alertsOf('prepayment_refunded_while_deducted', ivan.bill.id)).toHaveLength(0)
    })

    it('refuses a line the cards and the prepayment can no longer take back, and writes nothing', async () => {
      // The venue gave €190 of the prepayment back in its dashboard: €10 of it is left.
      const ivan = await advanced({ table: 6, prepaymentRefunded: 19_000 })
      expect(await tap(ivan.bill.id)).toMatchObject({
        status: 'refused',
        code: 'refund_above_payment',
      })
      expect(await rowsOf(ivan.bill.id)).toHaveLength(0)
      expect(await rowsOf(ivan.prepayment.id)).toHaveLength(0)
    })

    it('tries a part that did not go through again with a new key, and never pays it twice', async () => {
      const ivan = await advanced({ table: 7 })
      await tap(ivan.bill.id)
      const [first] = await rowsOf(ivan.prepayment.id)
      if (first === undefined) throw new Error('no row')
      expect(await failed(first.id)).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      // The answer again changes nothing.
      expect(await failed(first.id)).toMatchObject({ details: { changed: false } })
      let rows = await rowsOf(ivan.prepayment.id)
      expect(rows).toHaveLength(2)
      expect(rows[0]?.failed_at).not.toBeNull()
      expect(rows[1]).toMatchObject({ amount_minor: '2000', line_position: 1, failed_at: null })
      expect(rows[1]?.id).not.toBe(first.id)
      expect(await logOf(ivan.prepayment.id, 'payment.refund_requested')).toMatchObject([
        { to_state: 'requested' },
        { to_state: 'requested', reason: 'retry', details: { retryOf: first.id } },
      ])
      // Meanwhile the line reads being sent, its alert stays, and a tap pays nothing twice.
      expect(await lineState(ivan.bill.id)).toMatchObject({ state: 'sending', amountMinor: 3_000 })
      expect(
        (await alertsOf('payment_refunded', ivan.bill.id)).filter((a) => a.done_at === null),
      ).toHaveLength(1)
      expect(await tap(ivan.bill.id)).toMatchObject({ status: 'refused', code: 'refund_already' })

      // Its tries run out: it stays "did not go through", the card's part stands.
      for (let tries = 2; tries <= REFUND_CARD_TRIES; tries += 1) {
        const live = (await rowsOf(ivan.prepayment.id)).find((row) => row.failed_at === null)
        if (live === undefined) throw new Error('no live row')
        await failed(live.id)
      }
      rows = await rowsOf(ivan.prepayment.id)
      expect(rows).toHaveLength(REFUND_CARD_TRIES)
      expect(rows.every((row) => row.failed_at !== null)).toBe(true)
      expect(await lineState(ivan.bill.id)).toMatchObject({ state: 'sending', amountMinor: 1_000 })
    })

    it('runs both parts last-try failures at once without a deadlock, and closes the line alert once', async () => {
      const ivan = await advanced({ table: 9 })
      await tap(ivan.bill.id)
      const live = async (paymentId: string) => {
        const row = (await rowsOf(paymentId)).find((r) => r.failed_at === null)
        if (row === undefined) throw new Error('no live row')
        return row
      }
      // Both parts fail until each has one try left (the card's part is the bill's, the rest the
      // prepayment's).
      for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
        await failed((await live(ivan.bill.id)).id)
        await failed((await live(ivan.prepayment.id)).id)
      }
      const lastBill = await live(ivan.bill.id)
      const lastPrepayment = await live(ivan.prepayment.id)
      // The line has one alert; each last answer may close it, from either payment (#704).
      expect(
        (await alertsOf('payment_refunded', ivan.bill.id)).filter((a) => a.done_at === null),
      ).toHaveLength(1)
      // A short pause after each part's row is marked widens the window the two steps overlap in,
      // so the test does not depend on timing (the trigger is dropped after).
      await world.owner.query(`
        create or replace function restro.test_704_pause() returns trigger language plpgsql as $$
        begin
          if old.failed_at is null and new.failed_at is not null then perform pg_sleep(0.4); end if;
          return new;
        end $$`)
      await world.owner.query(
        `create trigger test_704_pause after update on restro.payment_refunds
         for each row when (new.id in ($1, $2)) execute function restro.test_704_pause()`.replace(
          /\$([12])/g,
          (_, n) => `'${[lastBill.id, lastPrepayment.id][Number(n) - 1]}'`,
        ),
      )
      let answers: Awaited<ReturnType<typeof failed>>[]
      try {
        answers = await Promise.all([failed(lastBill.id), failed(lastPrepayment.id)])
      } finally {
        await world.owner.query('drop trigger test_704_pause on restro.payment_refunds')
        await world.owner.query('drop function restro.test_704_pause()')
      }
      expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted'])
      for (const id of [ivan.bill.id, ivan.prepayment.id]) {
        expect((await rowsOf(id)).every((row) => row.failed_at !== null)).toBe(true)
      }
      const all = [
        ...(await alertsOf('payment_refunded', ivan.bill.id)),
        ...(await alertsOf('payment_refunded', ivan.prepayment.id)),
      ]
      expect(all).toHaveLength(1)
      expect(all[0]?.done_at).not.toBeNull()
    })

    it('nobody is told any longer that either part failed once the line is sent again (#1412)', async () => {
      const ivan = await advanced({ table: 11 })
      await tap(ivan.bill.id)
      for (const part of [ivan.bill, ivan.prepayment]) {
        const listed: Parameters<typeof observe>[1][number][] = []
        for (let tries = 1; tries <= REFUND_CARD_TRIES; tries += 1) {
          const live = (await rowsOf(part.id)).find((row) => row.failed_at === null)
          if (live === undefined) break
          const one = { ref: `re_${live.id}`, amountMinor: Number(live.amount_minor), rf: live.id }
          await sent(live.id, one.ref)
          await observe(part, [...listed, one])
          listed.push({ ...one, failed: true })
          await observe(part, listed)
        }
      }
      const open = async () =>
        (
          await Promise.all(
            [ivan.bill.id, ivan.prepayment.id].map((id) => alertsOf('payment_refund_failed', id)),
          )
        ).map((told) => told.filter((alert) => alert.done_at === null).length)
      expect(await open()).toEqual([1, 1])
      expect(await tap(ivan.bill.id)).toMatchObject({ status: 'accepted' })
      expect(await open()).toEqual([0, 0])
    })

    it('splits the card part across a group payment in proportion, then the rest to the prepayment', async () => {
      const group = await advanced({ table: 8, shared: [600, 400] })
      expect(await tap(group.bill.id)).toMatchObject({
        status: 'accepted',
        details: { amountMinor: 3_000, cards: 2, prepaymentMinor: 2_000 },
      })
      const cards = await rowsOf(group.bill.id)
      expect(cards.map((row) => [row.hold_id, row.amount_minor])).toEqual([
        [group.cards[0]?.holdId, '600'],
        [group.cards[1]?.holdId, '400'],
      ])
      expect((await rowsOf(group.prepayment.id)).map((row) => row.amount_minor)).toEqual(['2000'])
    })

    it('leaves out a card that was let go and charged all the same (#1290)', async () => {
      const group = await advanced({ table: 9, shared: [600, 400, 500] })
      // Its guest took their part back, and it is given back whole: it paid nothing of the bill.
      await world.owner.query(
        `update restro.payment_holds set reason = 'withdrawn' where id = $1`,
        [group.cards[2]?.holdId],
      )
      expect(await tap(group.bill.id)).toMatchObject({
        status: 'accepted',
        details: { amountMinor: 3_000, cards: 2, prepaymentMinor: 2_000 },
      })
      expect((await rowsOf(group.bill.id)).map((row) => [row.hold_id, row.amount_minor])).toEqual([
        [group.cards[0]?.holdId, '600'],
        [group.cards[1]?.holdId, '400'],
      ])
    })
  },
)
