// Who asked for a refund Restro sent (D148, #1211), on a real Postgres as the restro_app role.
// `payment_refunds.actor` is whoever wrote the row last (the worker once it sends, fails or reads the
// refund back, the manager who made or took back the storno, the worker again for an automatic
// retry), so the screens read the asker from the refund's own `payment.refund_requested` entry in
// the Log. Every test runs the real commands (staff's "Not served", the worker's `payment.refund_sent`
// and `payment.observe`, the storno) with the worker's own actor where the worker runs them, and
// reads both views after each step: the payment's sheet (`readPaymentDetail`) and the end of the
// night (`readNightPayments`), which the night's CSV is made from. Skipped without a database.
import { createHash, randomUUID } from 'node:crypto'
import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, readNightPayments, readPaymentDetail, type ServiceCommand } from './index'
import type { Who } from './night-read'
import { REFUND_CARD_TRIES } from './payment-refunds'
import { refundAskers, UNKNOWN_ASKER } from './refund-asker'

describe.skipIf(!hasDatabase)('who asked for a refund (as the restro_app role)', () => {
  let world: ServiceWorld
  let annId: string
  let borisId: string
  let milaId: string
  let nikolaId: string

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
    world = await openServiceWorld('refund-asker')
    // Two who mark a line "Not served", two managers (one reads, one makes the storno).
    annId = await person('Ann', ['alerts.answer'])
    borisId = await person('Boris', ['alerts.answer'])
    milaId = await person('Mila', ['night.view_full', 'log.view', 'money.follow_up'])
    nikolaId = await person('Nikola', ['night.view_full', 'log.view', 'money.follow_up'])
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
      jobId: `refund-asker-${randomUUID()}`,
      via: origin === 'staff' ? 'tonight' : 'worker',
    }) as ServiceContext
  const run = async (command: unknown, ctx: ServiceContext) =>
    (await applyService(world.app, command as ServiceCommand, ctx)).result
  /** The worker runs its steps as the system, never as a person. */
  const worker = () => context({ kind: 'system' }, 'worker')
  const tap = (paymentId: string, by: string, position = 1) =>
    run({ type: 'payment.refund_line', paymentId, position }, context(user(by)))
  const sentOk = (refundId: string, ref: string) =>
    run(
      { type: 'payment.refund_sent', refundId, outcome: 'sent', providerRefundRef: ref },
      worker(),
    )
  const sentFailed = (refundId: string) =>
    run({ type: 'payment.refund_sent', refundId, outcome: 'failed', code: 'declined' }, worker())
  const observe = (
    paid: { id: string; ref: string; capturedMinor: number },
    refunds: readonly { ref: string; amountMinor: number; rf?: string }[],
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
          failed: false,
          pending: false,
          ...(refund.rf === undefined ? {} : { restroRefundId: refund.rf }),
        })),
        dispute: null,
        disputeDueAt: null,
      },
      worker(),
    )
  const refundIdOf = (result: unknown) =>
    (result as { details: { refundId: string } }).details.refundId

  const nameOf = (who: Who | null): string | null =>
    who === null ? null : who.kind === 'person' ? who.name : who.kind
  const rowOf = (refundId: string, rows: readonly { id: string; actor: string }[]) =>
    rows.find((row) => row.id === refundId)

  // The two views of one payment, the way the screens name who asked.
  async function shown(paymentId: string) {
    const input = { tenantId: world.tenantId, venueId: world.venueId, actor: user(milaId) }
    const sheet = await readPaymentDetail(world.app, { ...input, paymentId })
    if (!sheet.ok) throw new Error(sheet.code)
    const night = await readNightPayments(world.app, input)
    if (!night.ok) throw new Error(night.code)
    const asked = (rows: readonly { refundId: string; requestedBy: Who | null }[]) =>
      Object.fromEntries(rows.map((row) => [row.refundId, nameOf(row.requestedBy)]))
    return {
      sheet: asked(sheet.detail?.refunds ?? []),
      night: asked((night.payments.money?.refunds ?? []).filter((r) => r.paymentId === paymentId)),
      lines: Object.fromEntries(
        (sheet.detail?.lines ?? []).flatMap((line) =>
          line.refund === null ? [] : [[line.position, nameOf(line.refund.by)]],
        ),
      ) as Record<number, string | null>,
      stornos: Object.fromEntries(
        (night.payments.money?.refunds ?? [])
          .filter((r) => r.paymentId === paymentId)
          .map((r) => [r.refundId, nameOf(r.storno?.who ?? null)]),
      ),
    }
  }
  /** Both views name exactly these askers, by refund id. */
  async function expectAsked(paymentId: string, expected: Record<string, string>, step = '') {
    const read = await shown(paymentId)
    // Soft: one run reports every step that names the wrong person, not only the first.
    expect.soft(read.sheet, `the payment’s sheet ${step}`).toEqual(expected)
    expect.soft(read.night, `the end of the night ${step}`).toEqual(expected)
    return read
  }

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

  interface Paid {
    readonly id: string
    readonly ref: string
    readonly capturedMinor: number
  }

  /** A captured payment of 22.00: line 1 two for 12.00, line 2 one for 10.00. */
  async function paid(): Promise<Paid> {
    const s = await sittingOf(someTable())
    const id = newId('py')
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured', $7, 2200, 0, 2200, 0, 'EUR',
               'sim-pay', $8, 'R-001211', 'FM-12345', now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        s.table,
        s.id,
        s.day,
        createHash('sha256').update(id).digest('hex'),
        ref,
      ],
    )
    for (const [index, closed] of [1_200, 1_000].entries()) {
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $6, '1', false, 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id, s.table, index + 1, closed, `Line ${index + 1}`],
      )
    }
    return { id, ref, capturedMinor: 2_200 }
  }

  interface Card extends Paid {
    readonly holdId: string
  }
  /** A captured group payment of 100.00 paid by four cards: line 1 a 12.00 drink, line 2 the rest. */
  async function sharedBill(): Promise<{ id: string; cards: Card[] }> {
    const s = await sittingOf(someTable())
    const parts = [4_000, 3_000, 1_500, 1_500]
    const id = newId('py')
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          shared_minor, receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured', $7, 10000, 0, 10000, 0, 'EUR',
               'sim-pay', 10000, 'R-001212', 'FM-12345', now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        s.table,
        s.id,
        s.day,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    const cards: Card[] = []
    for (const [index, part] of parts.entries()) {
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
          id,
          createHash('sha256').update(hold).digest('hex'),
          part,
          ref,
          index,
        ],
      )
      cards.push({ id, holdId: hold, ref, capturedMinor: part })
    }
    for (const [index, closed] of [1_200, 8_800].entries()) {
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $6, '1', false, 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id, s.table, index + 1, closed, `Line ${index + 1}`],
      )
    }
    return { id, cards }
  }

  /**
   * A booking whose 200.00 came online, taken off a bill whose lines the POS closed for 30.00,
   * 30.00 and 150.00: the card paid 10.00, so line 1 goes back as 10.00 to the card and 20.00 to the
   * booking's prepayment, and line 2 wholly to the prepayment.
   */
  async function advanced(): Promise<{ bill: Paid; prepayment: Paid }> {
    const s = await sittingOf(someTable())
    const reservationId = newId('rv')
    await world.owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          prepay_minor, prepay_currency, source, actor, job_id)
       values ($1, $2, $3, $4::date, $4::date + time '20:00', 'booking', 'reserved', 4, 'Ivan',
               20000, 'EUR', 'restro', 'system', 'test-seed')`,
      [reservationId, world.tenantId, world.venueId, s.day],
    )
    const prepaymentId = newId('py')
    const prepaymentRef = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, receipt_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 20000, 0, 20000, 0, 'EUR',
               'sim-pay', $7, 'R-001213', now(), 'guest', 'guest', 'test-seed')`,
      [
        prepaymentId,
        world.tenantId,
        world.venueId,
        reservationId,
        s.day,
        createHash('sha256').update(prepaymentId).digest('hex'),
        prepaymentRef,
      ],
    )
    await world.owner.query(
      `update restro.reservations
          set prepay_method = 'online', prepay_payment_id = $2, prepay_state = 'taken'
        where id = $1`,
      [reservationId, prepaymentId],
    )
    const billId = newId('py')
    const billRef = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, advance_minor, advance_reservation_id, captured_minor,
          refunded_minor, currency, provider_kind, provider_payment_ref, shared_minor,
          receipt_number, fiscal_memory_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured', $7, 1000, 0, 20000, $8, 1000,
               0, 'EUR', 'sim-pay', $9, null, 'R-001214', 'FM-12345', now(), 'restro', 'system',
               'test-seed')`,
      [
        billId,
        world.tenantId,
        world.venueId,
        s.table,
        s.id,
        s.day,
        createHash('sha256').update(billId).digest('hex'),
        reservationId,
        billRef,
      ],
    )
    for (const [index, closed] of [3_000, 3_000, 15_000].entries()) {
      await world.owner.query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, $5, '1', $6, $7, $6, '1', false, 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, billId, s.table, index + 1, closed, `Line ${index + 1}`],
      )
    }
    return {
      bill: { id: billId, ref: billRef, capturedMinor: 1_000 },
      prepayment: { id: prepaymentId, ref: prepaymentRef, capturedMinor: 20_000 },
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
        actor: string
      }>(
        `select id, hold_id, line_position, amount_minor, failed_at, confirmed_at, actor
           from restro.payment_refunds where payment_id = $1 order by seen_at, created_at, id`,
        [paymentId],
      )
    ).rows

  it('names the person who marked the line while the refund is asked for, sent, confirmed and its storno made and taken back', async () => {
    const target = await paid()
    const refundId = refundIdOf(await tap(target.id, annId))
    // Asked for: the row is the person's own.
    await expectAsked(target.id, { [refundId]: 'Ann' }, 'once asked for')

    // The worker sends it: the row's actor is now the system, the screens still name Ann.
    expect(await sentOk(refundId, 're_ask_1')).toMatchObject({ status: 'accepted' })
    expect(rowOf(refundId, await rowsOf(target.id))?.actor).toBe('system')
    await expectAsked(target.id, { [refundId]: 'Ann' }, 'once sent')

    // The provider's list shows it: confirmed.
    expect(
      await observe(target, [{ ref: 're_ask_1', amountMinor: 1_200, rf: refundId }]),
    ).toMatchObject({ status: 'accepted', details: { refundsConfirmed: 1 } })
    expect((await rowsOf(target.id))[0]?.confirmed_at).not.toBeNull()
    await expectAsked(target.id, { [refundId]: 'Ann' }, 'once confirmed')

    // A second staff member says the storno was made: they are the one who made it, Ann is still
    // the one who marked the line.
    const done = await run({ type: 'payment.storno_done', refundId }, context(user(milaId)))
    expect(done).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(rowOf(refundId, await rowsOf(target.id))?.actor).toBe(`user:${milaId}`)
    const afterStorno = await expectAsked(target.id, { [refundId]: 'Ann' }, 'after the storno')
    expect.soft(afterStorno.stornos[refundId]).toBe('Mila')
    expect.soft(afterStorno.lines[1]).toBe('Ann')

    // Taking the storno back (by a third person's session of the same manager, or the same) does
    // not make anyone the asker either.
    const token = {
      entry: (done as unknown as { details: { undoEntry: number } }).details.undoEntry,
    }
    expect(
      await run({ type: 'payment.storno_undo', refundId, undo: token }, context(user(nikolaId))),
    ).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(rowOf(refundId, await rowsOf(target.id))?.actor).toBe(`user:${nikolaId}`)
    const afterUndo = await expectAsked(target.id, { [refundId]: 'Ann' }, 'after taking it back')
    expect.soft(afterUndo.stornos[refundId]).toBeNull()
    expect.soft(afterUndo.lines[1]).toBe('Ann')
  })

  it('names the person for a refund that failed, and each refund asked again by another person names its own', async () => {
    const target = await paid()
    const first = refundIdOf(await tap(target.id, annId))
    expect(await sentFailed(first)).toMatchObject({
      status: 'accepted',
      details: { changed: true },
    })
    expect((await rowsOf(target.id))[0]?.failed_at).not.toBeNull()
    await expectAsked(target.id, { [first]: 'Ann' }, 'failed')

    // Boris presses "Not served" again on the same line: a new refund, asked for by Boris.
    const second = refundIdOf(await tap(target.id, borisId))
    expect(second).not.toBe(first)
    await expectAsked(target.id, { [first]: 'Ann', [second]: 'Boris' }, 'asked again')

    // It fails as well, and Ann presses it a third time.
    expect(await sentFailed(second)).toMatchObject({ status: 'accepted' })
    const third = refundIdOf(await tap(target.id, annId))
    let read = await expectAsked(
      target.id,
      { [first]: 'Ann', [second]: 'Boris', [third]: 'Ann' },
      'third ask',
    )
    expect.soft(read.lines[1]).toBe('Ann')

    // The third goes through: the line reads the person who asked for the refund that stands.
    await sentOk(third, 're_ask_3')
    await observe(target, [{ ref: 're_ask_3', amountMinor: 1_200, rf: third }])
    read = await expectAsked(
      target.id,
      { [first]: 'Ann', [second]: 'Boris', [third]: 'Ann' },
      'third confirmed',
    )
    expect.soft(read.lines[1]).toBe('Ann')

    // Boris asked for a line again at another time: theirs is shown for the one that stands.
    const next = await paid()
    const a = refundIdOf(await tap(next.id, annId))
    await sentFailed(a)
    const b = refundIdOf(await tap(next.id, borisId))
    read = await expectAsked(next.id, { [a]: 'Ann', [b]: 'Boris' })
    expect.soft(read.lines[1]).toBe('Boris')
  })

  it('names the person for a card of a group payment that is tried again by itself, through every retry', async () => {
    const bill = await sharedBill()
    expect(await tap(bill.id, annId)).toMatchObject({ status: 'accepted', details: { cards: 4 } })
    const card = bill.cards[0] as Card
    const live = async () =>
      (await rowsOf(bill.id)).find((row) => row.hold_id === card.holdId && row.failed_at === null)
    const asked = Object.fromEntries((await rowsOf(bill.id)).map((row) => [row.id, 'Ann']))
    expect(Object.keys(asked)).toHaveLength(4)
    await expectAsked(bill.id, asked)

    // The first card's refund fails: the worker's own retry is a new row of the system's.
    for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
      const row = await live()
      if (row === undefined) throw new Error('no live row')
      expect(await sentFailed(row.id)).toMatchObject({ status: 'accepted' })
      const retry = await live()
      expect(retry, `retry ${tries}`).toBeDefined()
      expect(retry?.id).not.toBe(row.id)
      expect(retry?.actor).toBe('system')
      asked[retry?.id as string] = 'Ann'
      const read = await expectAsked(bill.id, asked)
      expect.soft(read.lines[1]).toBe('Ann')
    }
    expect(Object.keys(asked)).toHaveLength(4 + REFUND_CARD_TRIES - 1)

    // The other three cards get theirs back, and this card's tries run out.
    for (const [index, other] of bill.cards.entries()) {
      if (index === 0) continue
      const mine = (await rowsOf(bill.id)).find((row) => row.hold_id === other.holdId)
      if (mine === undefined) throw new Error('no row')
      await sentOk(mine.id, `re_group_${index}`)
      await observe(other, [
        { ref: `re_group_${index}`, amountMinor: Number(mine.amount_minor), rf: mine.id },
      ])
    }
    // Staff send that part again: the new request is Boris's own.
    const last = await live()
    if (last === undefined) throw new Error('no live row')
    await sentFailed(last.id)
    const before = new Set((await rowsOf(bill.id)).map((row) => row.id))
    expect(await tap(bill.id, borisId)).toMatchObject({
      status: 'accepted',
      details: { cards: 1, resent: true },
    })
    const added = (await rowsOf(bill.id)).filter((row) => !before.has(row.id))
    expect(added).toHaveLength(1)
    asked[added[0]?.id as string] = 'Boris'
    await expectAsked(bill.id, asked)
  })

  it('names the person for a part of a line that went back to a booking’s prepayment and is tried again', async () => {
    const ivan = await advanced()
    // Line 1: 10.00 to the card, 20.00 to the booking's prepayment. Ann marked it.
    expect(await tap(ivan.bill.id, annId, 1)).toMatchObject({ status: 'accepted' })
    // Line 2: all 30.00 to the prepayment. Boris marked it.
    expect(await tap(ivan.bill.id, borisId, 2)).toMatchObject({ status: 'accepted' })
    const card = (await rowsOf(ivan.bill.id))[0]
    const parts = await rowsOf(ivan.prepayment.id)
    const [line1, line2] = parts
    if (card === undefined || line1 === undefined || line2 === undefined) throw new Error('no rows')
    expect([line1.line_position, line2.line_position]).toEqual([1, 2])
    const asked: Record<string, string> = {
      [line1.id]: 'Ann',
      [line2.id]: 'Boris',
    }
    // A prepayment has no sheet of its own (it has no table): the end of the night lists its refunds.
    expect.soft((await shown(ivan.prepayment.id)).night).toEqual(asked)
    // The bill's lines read the person for each line, whichever payment its row is of.
    expect.soft((await shown(ivan.bill.id)).lines).toEqual({ 1: 'Ann', 2: 'Boris' })

    // The prepayment's part of line 2 fails: a retry by the worker, then another.
    for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
      const live = (await rowsOf(ivan.prepayment.id)).find(
        (row) => row.line_position === 2 && row.failed_at === null,
      )
      if (live === undefined) throw new Error('no live row')
      expect(await sentFailed(live.id)).toMatchObject({ status: 'accepted' })
      const retry = (await rowsOf(ivan.prepayment.id)).find(
        (row) => row.line_position === 2 && row.failed_at === null,
      )
      expect(retry?.actor).toBe('system')
      asked[retry?.id as string] = 'Boris'
      expect.soft((await shown(ivan.prepayment.id)).night).toEqual(asked)
      // Line 2 is read from the prepayment's rows alone (the card has nothing of it).
      expect.soft((await shown(ivan.bill.id)).lines).toEqual({ 1: 'Ann', 2: 'Boris' })
    }
    // The card's own part, read back by the provider, is still the person's.
    await sentOk(card.id, 're_card_ask')
    await observe(ivan.bill, [{ ref: 're_card_ask', amountMinor: 1_000, rf: card.id }])
    expect(await expectAsked(ivan.bill.id, { [card.id]: 'Ann' })).toBeDefined()
  })

  it('shows Restro, never the row’s own actor, when the Log has no request for a refund', async () => {
    const target = await paid()
    const refundId = refundIdOf(await tap(target.id, annId))
    // The row's actor is a real person's (Mila made the storno); the entry that names the asker is
    // gone, as in a venue whose refund the Log never held.
    await sentOk(refundId, 're_ask_missing')
    await observe(target, [{ ref: 're_ask_missing', amountMinor: 1_200, rf: refundId }])
    await run({ type: 'payment.storno_done', refundId }, context(user(milaId)))
    await world.owner.query(
      "update restro.log_entries set kind = 'payment.refund_seen' where kind = 'payment.refund_requested' and details ->> 'refundId' = $1",
      [refundId],
    )
    expect(rowOf(refundId, await rowsOf(target.id))?.actor).toBe(`user:${milaId}`)
    await expectAsked(target.id, { [refundId]: 'restro' })
  })

  it('follows a chain of retries to its first request, and never loops or guesses on a broken one', async () => {
    const paymentId = newId('py')
    const [a, b, c, d, e, f] = [
      newId('rf'),
      newId('rf'),
      newId('rf'),
      newId('rf'),
      newId('rf'),
      newId('rf'),
    ]
    const entry = async (refundId: string, retryOf: string | null, actor: string) =>
      world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, payment_id, to_state, details, retention,
            source, actor, job_id)
         values ($1, $2, current_date, 'payment.refund_requested', $3, 'requested', $4::jsonb,
                 'record', 'worker', $5, 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          paymentId,
          JSON.stringify({ refundId, ...(retryOf === null ? {} : { retryOf }) }),
          actor,
        ],
      )
    // a is asked for by Ann; b retries a, c retries b (the worker's own entries).
    await entry(a, null, `user:${annId}`)
    await entry(b, a, 'system')
    await entry(c, b, 'system')
    // d and e follow each other: a loop. f follows a refund with no entry at all.
    await entry(d, e, 'system')
    await entry(e, d, 'system')
    await entry(f, newId('rf'), 'system')
    const read = await withTenant(world.app, world.tenantId, (tx) =>
      refundAskers(
        tx,
        world.venueId,
        [a, b, c, d, e, f, newId('rf')].map((refundId) => ({
          refundId: refundId as string,
          paymentId,
        })),
        new Date().toISOString().slice(0, 10),
      ),
    )
    expect([a, b, c].map((id) => read.get(id))).toEqual(Array(3).fill(`user:${annId}`))
    expect([d, e, f].map((id) => read.get(id))).toEqual(Array(3).fill(UNKNOWN_ASKER))
    expect(read.size).toBe(7)
  })
})
