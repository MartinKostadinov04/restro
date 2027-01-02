// The commands of a payment that closes the guests' whole bill on their own table (ticket #1465,
// D221), each asked on its own on a real Postgres, as the restro_app role: what a run that lost its
// turn, an older worker beside a new one, or a repeated job would send. The whole way, against the
// simulated POS, is `apps/worker/tests/whole-bill.test.ts`. Skipped without a database.

import { createHash, randomUUID } from 'node:crypto'
import { withTenant } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService, readLog, readNightPayments, readPaymentDetail, readTonight } from './index'
import { openVenuePayment } from './open-payments'
import { serviceDayTotals } from './service-day-close'

const BILL = 'bill-1'
const LINE = 'line-1'
const AMOUNT = 1_000

describe.skipIf(!hasDatabase)('the whole bill on the guests’ own table (restro_app role)', () => {
  let world: ServiceWorld
  let sittingId: string
  let ownerId: string

  const guestTable = () => world.tables[3] as string
  const paymentTable = () => world.tables[0] as string
  const sql = <T extends object = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    world.owner.query<T>(text, values).then(({ rows }) => rows)

  beforeAll(async () => {
    world = await openServiceWorld('whole-bill')
    sittingId = await world.openSitting(guestTable())
    ownerId = await world.addUser('owner')
    await sql(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `acct_${randomUUID().replaceAll('-', '')}`],
    )
    await sql(`update restro.tables set tag = 'payment' where id = $1`, [paymentTable()])
  })

  afterAll(async () => {
    await world?.close()
  })

  beforeEach(async () => {
    await sql(
      `update restro.payments
          set state = 'released', reason = 'test', settled_at = now(), payment_table_id = null
        where tenant_id = $1 and state not in ('released', 'captured')`,
      [world.tenantId],
    )
    await sql(
      `update restro.payment_holds set state = 'released', settled_at = now()
        where tenant_id = $1 and state = 'held'`,
      [world.tenantId],
    )
    await sql(`update restro.locks set holder = null where tenant_id = $1`, [world.tenantId])
    await sql(`update restro.payment_accounts set paying_paused_at = null where tenant_id = $1`, [
      world.tenantId,
    ])
  })

  /**
   * A payment of the one line of the guests' bill, in `state`, its wait ending `endsInMs` from now. Its
   * service day is its sitting's: after midnight the calendar is a day ahead of it.
   */
  async function payment(
    state = 'held',
    captured = false,
    endsInMs = 60_000,
    line = LINE,
  ): Promise<string> {
    const id = newId('py')
    await sql(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          action_id, amount_minor, tip_minor, currency, provider_kind, queue_ends_at,
          captured_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, (select service_date from restro.sittings where id = $5),
          'on_bill', $6, $7, $8, $9, 0, 'EUR', 'sim-pay',
          now() + ($10 || ' milliseconds')::interval, $11, 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        guestTable(),
        sittingId,
        state,
        createHash('sha256').update(id).digest('hex'),
        randomUUID(),
        AMOUNT,
        String(endsInMs),
        captured ? AMOUNT : null,
      ],
    )
    await sql(
      `insert into restro.payment_lines
         (tenant_id, venue_id, payment_id, table_id, position, pos_line_ref, quantity,
          pos_amount_minor, display_name, source, actor, job_id)
       values ($1, $2, $3, $4, 1, $5, 1, $6, 'Gin tonic', 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, id, guestTable(), line, AMOUNT],
    )
    return id
  }

  const ask = (command: Record<string, unknown>) =>
    applyService(world.app, command as never, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `job-${randomUUID()}`,
    }).then(({ result }) => result)

  const bills = (lines = [{ pos: LINE, quantity: '1', amountMinor: AMOUNT }]) => [
    { pos: BILL, totalMinor: AMOUNT, paidMinor: 0, paymentInFlight: false, lines },
  ]
  const turn = async (paymentId: string): Promise<number> => {
    const taken = await ask({ type: 'payment.turn', paymentId, release: null })
    return Number(taken.details?.fence)
  }
  const take = (paymentId: string, fence: number) =>
    ask({ type: 'payment.whole_bill', paymentId, fence, supported: true, bills: bills() })
  const check = (paymentId: string, wholeBill: unknown, heldMinor: number | null = AMOUNT) =>
    ask({
      type: 'payment.checked',
      paymentId,
      isolated:
        wholeBill === null
          ? {
              bills: 1,
              totalMinor: AMOUNT,
              paidMinor: 0,
              lines: [{ quantity: '1', amountMinor: AMOUNT }],
            }
          : null,
      real: [],
      wholeBill,
      partialCapture: true,
      heldMinor,
    })
  const closed = (paymentId: string, code: string) =>
    ask({
      type: 'payment.closed',
      paymentId,
      outcome: 'refused',
      code,
      receiptNumber: null,
      fiscalMemoryNumber: null,
    })
  const claim = (paymentId: string) =>
    ask({ type: 'payment.claim_table', paymentId, freeTables: [paymentTable()] })
  const stored = async (id: string) =>
    (
      await sql<{ state: string; reason: string | null; on: string | null; open: boolean }>(
        `select state, reason, payment_table_id as on,
                (select bool_and(open) from restro.payment_lines where payment_id = payments.id) as open
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const steps = async (id: string) =>
    (
      await sql<{ outcome: string }>(
        `select outcome from restro.payment_steps
          where payment_id = $1 and step = 'wholeBill' order by seq`,
        [id],
      )
    ).map((row) => row.outcome)

  /** What the question to staff says of it. */
  const asked = async (id: string) =>
    (
      await sql<{ details: Record<string, unknown> }>(
        `select details from restro.alerts where subject_id = $1 and kind = 'payment_unconfirmed'`,
        [id],
      )
    )[0]?.details

  type MoveOutcome = 'attempting' | 'done' | 'refused' | 'unknown'
  /** The worker's own rows of a move to the payment table: kept before the call, and its answer. */
  async function moved(
    id: string,
    outcomes: readonly MoveOutcome[] = ['attempting', 'done'],
  ): Promise<void> {
    for (const outcome of outcomes) {
      const step = await ask({
        type: 'payment.step',
        paymentId: id,
        step: 'isolateLines',
        outcome,
        answer: null,
        idempotencyKey: `${id}-isolate`,
      })
      expect(step).toMatchObject({ status: 'accepted' })
    }
  }

  /** A payment whose bill changed between the money and the close: it waits for a payment table. */
  async function left(): Promise<string> {
    const id = await payment()
    await take(id, await turn(id))
    await check(id, bills())
    await sql(`update restro.payments set captured_minor = $2 where id = $1`, [id, AMOUNT])
    await closed(id, 'bill_changed')
    return id
  }

  it('the turn is renewed by the run that holds it, and lost by one whose turn was taken', async () => {
    const id = await payment()
    const fence = await turn(id)
    const renew = (held: number) =>
      ask({ type: 'payment.turn', paymentId: id, release: null, renew: held })
    expect(await renew(fence)).toMatchObject({ details: { turn: 'renewed' } })
    expect(await renew(fence + 1)).toMatchObject({ details: { turn: 'lost' } })
    await ask({ type: 'payment.turn', paymentId: id, release: fence })
    expect(await renew(fence)).toMatchObject({ details: { turn: 'lost' } })
  })

  it('the bill is taken only in the turn it was read in, and once', async () => {
    const id = await payment()
    const fence = await turn(id)
    expect(await take(id, fence + 1)).toMatchObject({ details: { because: 'no_turn' } })
    expect([(await stored(id))?.state, await steps(id)]).toEqual(['held', []])
    expect(await take(id, fence)).toMatchObject({ details: { own: true } })
    expect(await stored(id)).toMatchObject({ state: 'isolated', on: null })
    await take(id, fence)
    expect(await steps(id)).toEqual(['done'])
  })

  it('a reading that is not complete, or a stopped account, takes nothing', async () => {
    const id = await payment()
    const fence = await turn(id)
    const read = { type: 'payment.whole_bill', paymentId: id, fence, supported: true, bills: null }
    await ask(read)
    await sql(`update restro.payment_accounts set paying_paused_at = now() where tenant_id = $1`, [
      world.tenantId,
    ])
    await take(id, fence)
    expect([(await stored(id))?.state, await steps(id)]).toEqual(['held', []])
  })

  it('a check of the other kind settles nothing: an older worker’s beside a newer one', async () => {
    const own = await payment()
    await take(own, await turn(own))
    expect(await check(own, null)).toMatchObject({ status: 'refused', code: 'payment_changed' })
    expect(await stored(own)).toMatchObject({ state: 'isolated', reason: null })
    expect(await check(own, bills())).toMatchObject({ details: { state: 'checked' } })
    await sql(`update restro.payments set state = 'released', settled_at = now() where id = $1`, [
      own,
    ])

    const moved = await payment('isolated')
    await sql(`update restro.payments set payment_table_id = $2 where id = $1`, [
      moved,
      paymentTable(),
    ])
    expect(await check(moved, bills())).toMatchObject({
      status: 'refused',
      code: 'payment_changed',
    })
    expect(await stored(moved)).toMatchObject({ state: 'isolated', reason: null })
  })

  it('only the first refused close as changed leaves the guests’ table; the next is a question', async () => {
    const id = await left()
    expect(await stored(id)).toMatchObject({ state: 'checked', on: null, open: true })
    expect(await steps(id)).toEqual(['done', 'refused'])
    expect(await claim(id)).toMatchObject({ details: { paymentTableId: paymentTable() } })
    await moved(id)
    await closed(id, 'bill_changed')
    expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
    expect(await asked(id)).not.toHaveProperty('ownTable')
    expect(await steps(id)).toEqual(['done', 'refused'])
  })

  it('the close is sent once on the guests’ table, and once more only on the payment table', async () => {
    const id = await payment()
    await take(id, await turn(id))
    await check(id, bills())
    await sql(`update restro.payments set captured_minor = $2 where id = $1`, [id, AMOUNT])
    const attempt = () =>
      ask({
        type: 'payment.step',
        paymentId: id,
        step: 'payAndClose',
        outcome: 'attempting',
        answer: null,
        idempotencyKey: `${id}-close`,
      })
    expect(await attempt()).toMatchObject({ status: 'accepted' })
    expect(await attempt()).toMatchObject({ status: 'refused', code: 'step_attempted' })
    await closed(id, 'bill_changed')
    await claim(id)
    expect(await attempt()).toMatchObject({ status: 'accepted' })
    expect(await attempt()).toMatchObject({ status: 'refused', code: 'step_attempted' })
  })

  describe('a bill that changed, shared by two cards', () => {
    /** Two guests' cards on the whole bill, taken on the guests' table; the first charged or not. */
    async function shared(charged: boolean): Promise<string> {
      const id = await payment()
      await take(id, await turn(id))
      await sql(`update restro.payments set shared_minor = $2 where id = $1`, [id, AMOUNT])
      for (const captured of [charged, false]) {
        const hold = newId('ph')
        await sql(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
              currency, provider_kind, captured_minor, settled_at, source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, $7, 0, 'EUR', 'sim-pay', $8,
              case when $5 = 'captured' then now() end, 'restro', 'system', 'test-seed')`,
          [
            hold,
            world.tenantId,
            world.venueId,
            id,
            captured ? 'captured' : 'held',
            createHash('sha256').update(hold).digest('hex'),
            AMOUNT / 2,
            captured ? AMOUNT / 2 : null,
          ],
        )
      }
      return id
    }
    const changed = bills([{ pos: LINE, quantity: '1', amountMinor: AMOUNT + 1 }])

    it.each([
      ['no card charged: it ends there, and nothing leaves', false, 'cancelling', ['done']],
      ['a card charged: it leaves with what it paid', true, 'isolated', ['done', 'refused']],
    ] as const)('before the money, %s', async (_, charged, state, route) => {
      const id = await shared(charged)
      await check(id, changed)
      expect([(await stored(id))?.state, await steps(id)]).toEqual([state, route])
    })

    it.each([
      ['no card charged: it ends there, and nothing leaves', false, 'cancelling', ['done']],
      ['a card charged: it leaves with what it paid', true, 'isolated', ['done', 'refused']],
    ] as const)('between the cards, %s', async (_, charged, state, route) => {
      const id = await shared(charged)
      await sql(`update restro.payments set state = 'checked' where id = $1`, [id])
      await closed(id, 'bill_changed')
      expect([(await stored(id))?.state, await steps(id)]).toEqual([state, route])
    })
  })

  it('another refusal on the guests’ table is a question, and leaves nothing', async () => {
    const id = await payment()
    await take(id, await turn(id))
    await check(id, bills())
    await closed(id, 'bill_locked')
    expect(await stored(id)).toMatchObject({ state: 'unconfirmed', open: true })
    expect(await steps(id)).toEqual(['done'])
  })

  it('after the money it goes before every payment not charged yet, and through a pause', async () => {
    const paid = await left()
    const early = await payment('queued', false, 1_000, 'line-2')
    await claim(early)
    expect(await stored(early)).toMatchObject({ state: 'queued', on: null })
    await sql(`update restro.payment_accounts set paying_paused_at = now() where tenant_id = $1`, [
      world.tenantId,
    ])
    await claim(paid)
    expect(await stored(paid)).toMatchObject({ state: 'checked', on: paymentTable() })
  })

  it('the Log and the payment’s sheet never say a bill was moved that stood where it was', async () => {
    const reader = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user' as const, userId: ownerId, sessionId: `ses_${ownerId}` },
    }
    const told = async (paymentId: string) => {
      const detail = await readPaymentDetail(world.app, { ...reader, paymentId })
      const log = await readLog(world.app, reader)
      if (!detail.ok || !log.ok) throw new Error('not read')
      const sheet = detail.detail?.steps.map((step) => step.toState)
      const lines = log.page.rows.filter(
        (row) => row.paymentId === paymentId && row.kind === 'payment.state',
      )
      expect(lines.map((row) => row.toState).reverse()).toEqual(sheet)
      return sheet
    }
    // It leaves its table after the money, waits for a payment table and then does move to one.
    const id = await left()
    expect(await told(id)).toEqual(['own_table', 'checked', 'queued'])
    await claim(id)
    // The payment table is claimed, and nothing was moved to it yet (#1510).
    expect(await told(id)).toEqual(['own_table', 'checked', 'queued', 'queued'])
    await moved(id)
    expect(await told(id)).toEqual(['own_table', 'checked', 'queued', 'isolated'])

    // A check that could not look: nothing was charged, and nothing had moved.
    await sql(`update restro.payments set state = 'released', settled_at = now() where id = $1`, [
      id,
    ])
    await sql(`update restro.payment_lines set open = false where payment_id = $1`, [id])
    await sql(`update restro.locks set holder = null where tenant_id = $1`, [world.tenantId])
    const unread = await payment()
    await take(unread, await turn(unread))
    await check(unread, bills(), null)
    expect(await stored(unread)).toMatchObject({ state: 'isolated', reason: 'check_failed' })
    expect(await told(unread)).toEqual(['own_table', 'own_table'])
  })

  it('with no table in time it is a question, and its lines stay taken', async () => {
    const id = await left()
    await sql(`update restro.payments set queue_ends_at = now() where id = $1`, [id])
    const none = await ask({ type: 'payment.claim_table', paymentId: id, freeTables: [] })
    expect(none).toMatchObject({ details: { state: 'unconfirmed' } })
    expect(await stored(id)).toMatchObject({ reason: 'close_refused', on: null, open: true })
    expect(await asked(id)).toMatchObject({ question: 'paid', ownTable: true })
  })

  // The one rule of where the bill stands (`onOwnTable`), and when its payment table is given back.
  describe('a payment table claimed after the money was taken (#1510)', () => {
    const answer = async (paymentId: string) => {
      const context = {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'staff' as const,
        actor: { kind: 'user' as const, userId: ownerId, sessionId: 'session-1' },
        jobId: `job-${randomUUID()}`,
        via: 'tonight' as const,
      }
      const command = {
        type: 'payment.answer',
        paymentId,
        answering: 'close',
        answer: 'paid_twice',
      }
      return (await applyService(world.app, command as never, context)).result
    }
    const freed = (paymentId: string) => ask({ type: 'payment.table_freed', paymentId })
    /** Asked about with its payment table claimed, after `outcomes` of moves to it. */
    const askedAfter = async (outcomes: readonly MoveOutcome[]) => {
      const id = await left()
      await claim(id)
      if (outcomes.length > 0) await moved(id, outcomes)
      await closed(id, 'bill_changed')
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', on: paymentTable() })
      return id
    }

    it.each([
      ['no move was sent', []],
      ['the only move was refused', ['attempting', 'refused']],
      ['every move was refused', ['attempting', 'refused', 'attempting', 'refused']],
    ] as const)(
      '%s: the bill is on the guests’ table, and "Paid twice" frees the payment table',
      async (_, outcomes) => {
        const id = await askedAfter(outcomes)
        expect(await asked(id)).toMatchObject({ ownTable: true })
        // Until somebody answers, the table stays held.
        expect(await freed(id)).toMatchObject({ status: 'refused', code: 'payment_not_final' })
        expect(await answer(id)).toMatchObject({ status: 'accepted' })
        expect(await freed(id)).toMatchObject({ status: 'accepted' })
        expect(await stored(id)).toMatchObject({
          state: 'unconfirmed',
          reason: 'paid_twice',
          on: null,
        })
        const locks = await sql(
          `select holder from restro.locks where scope = 'payment_table' and key = $1`,
          [paymentTable()],
        )
        expect(locks).toEqual([{ holder: null }])
      },
    )

    it.each([
      ['a move has no answer kept', ['attempting']],
      ['a move’s answer is not known', ['attempting', 'unknown']],
      ['a move was made', ['attempting', 'done']],
      [
        'a move was refused after one with no answer',
        ['attempting', 'unknown', 'attempting', 'refused'],
      ],
    ] as const)(
      '%s: the bill may be on the payment table, which stays held',
      async (_, outcomes) => {
        const id = await askedAfter(outcomes)
        expect(await asked(id)).not.toHaveProperty('ownTable')
        expect(await answer(id)).toMatchObject({
          status: 'refused',
          code: 'payment_answer_not_asked',
        })
        expect(await freed(id)).toMatchObject({ status: 'refused', code: 'payment_not_final' })
        expect(await stored(id)).toMatchObject({ on: paymentTable() })
      },
    )

    it('once staff are asked, no move may set out any more', async () => {
      const id = await askedAfter([])
      const step = await ask({
        type: 'payment.step',
        paymentId: id,
        step: 'isolateLines',
        outcome: 'attempting',
        answer: null,
        idempotencyKey: `${id}-isolate`,
      })
      expect(step).toMatchObject({ status: 'refused', code: 'payment_moved_on' })
    })
  })

  describe('"Paid twice": the bill on the guests’ table was paid another way too', () => {
    /** A paid bill left open on the guests' own table, asked about; `ref` is its charge. */
    async function question(): Promise<{ id: string; ref: string }> {
      const id = await left()
      const ref = `simpay_${id}`
      await sql(
        `update restro.payments set queue_ends_at = now(), provider_payment_ref = $2 where id = $1`,
        [id, ref],
      )
      await ask({ type: 'payment.claim_table', paymentId: id, freeTables: [] })
      return { id, ref }
    }
    const answer = (paymentId: string, value = 'paid_twice', userId = ownerId) =>
      applyService(
        world.app,
        { type: 'payment.answer', paymentId, answering: 'close', answer: value } as never,
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'staff',
          actor: { kind: 'user', userId, sessionId: 'session-1' },
          jobId: `job-${randomUUID()}`,
          via: 'tonight',
        },
      ).then(({ result }) => result)
    const refund = (of: { id: string; ref: string }, ...amounts: number[]) =>
      reading(
        of,
        amounts.map((amountMinor) => ({ amountMinor })),
      )
    const reading = (
      of: { id: string; ref: string },
      refunds: readonly { amountMinor: number; pending?: boolean; failed?: boolean }[],
    ) =>
      ask({
        type: 'payment.observe',
        paymentId: of.id,
        providerKind: 'sim-pay',
        providerPaymentRef: of.ref,
        capturedMinor: AMOUNT,
        refunds: refunds.map((one, n) => ({
          ref: `simre_${n}_${of.id}`,
          failed: false,
          pending: false,
          ...one,
        })),
        dispute: null,
        disputeDueAt: null,
      })
    const alertsOf = (id: string) =>
      sql<{ kind: string; open: boolean; next: Date | null; details: Record<string, unknown> }>(
        `select kind, done_at is null as open, next_repeat_at as next, details
           from restro.alerts where subject_id = $1 order by raised_at`,
        [id],
      )
    const openKinds = async (id: string) =>
      (await alertsOf(id)).filter((alert) => alert.open).map((alert) => alert.kind)
    const night = async () => {
      const read = await readNightPayments(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: { kind: 'user', userId: ownerId, sessionId: `ses_${ownerId}` },
      })
      if (!read.ok) throw new Error(read.code)
      return read.payments
    }
    const listed = async (id: string) =>
      (await night()).fix.find((fix) => fix.payment.id === id) ?? null
    /** The refunds of it that still ask for a storno. */
    const stornos = async (id: string) =>
      (await night()).stornoFix.filter((row) => row.paymentId === id).length
    const blocksDisconnect = () =>
      withTenant(world.app, world.tenantId, (tx) => openVenuePayment(tx, world.venueId)).then(
        (open) => open !== null,
      )

    it('is refused while part of the bill is still to be collected', async () => {
      const of = await question()
      const toCollect = (minor: number) =>
        sql(
          `update restro.alerts set details = details || jsonb_build_object('toCollectMinor', $2::int)
            where subject_id = $1`,
          [of.id, minor],
        )
      await toCollect(500)
      expect(await answer(of.id)).toMatchObject({
        status: 'refused',
        code: 'payment_answer_not_asked',
      })
      expect(await stored(of.id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
      await toCollect(0)
      expect(await answer(of.id)).toMatchObject({ status: 'accepted' })
    })

    it('is told to nobody again and stays listed, on Tonight and at the end of the night, until the card is refunded in full', async () => {
      const of = await question()
      await sql(`update restro.alerts set next_repeat_at = now() where subject_id = $1`, [of.id])
      expect(await answer(of.id)).toMatchObject({
        status: 'accepted',
        details: { answer: 'paid_twice' },
      })
      expect(await stored(of.id)).toMatchObject({ state: 'unconfirmed', reason: 'paid_twice' })
      const [alert] = await alertsOf(of.id)
      expect(alert).toMatchObject({
        open: true,
        next: null,
        details: { paidTwice: true, quietFor: ['push', 'venueTelegram', 'team'] },
      })
      expect(await listed(of.id)).toMatchObject({ paidTwice: true, ownTable: true, question: null })
      expect(await blocksDisconnect()).toBe(true)

      // A part given back leaves it as it was.
      await refund(of, 400)
      expect(await openKinds(of.id)).toContain('payment_unconfirmed')
      expect(await listed(of.id)).toMatchObject({ paidTwice: true })

      await refund(of, 400, 600)
      expect(await openKinds(of.id)).not.toContain('payment_unconfirmed')
      expect(await listed(of.id)).toBeNull()
      expect(await stored(of.id)).toMatchObject({ state: 'unconfirmed', reason: 'paid_twice' })
      expect(await blocksDisconnect()).toBe(false)
    })

    it('asks for no storno, of a part or of all of it, and not of a refund made before the answer', async () => {
      const early = await question()
      await refund(early, 300)
      const before = await stornos(early.id)
      await answer(early.id)
      expect(await stornos(early.id)).toBe(0)
      await refund(early, 300, 700)
      expect(await stornos(early.id)).toBe(0)
      expect(await openKinds(early.id)).not.toContain('payment_unconfirmed')
      // What is told of a refund made outside Restro asks nobody for a storno either.
      const told = (await alertsOf(early.id)).filter((alert) => alert.kind === 'payment_refunded')
      expect(told.map((alert) => alert.details.noReceipt ?? false)).toEqual([false, true])
      // The same refund with the bill's own receipt printed is asked for: the answer is what ends it.
      expect(before).toBe(1)
    })

    it('refunded in full before the answer, it ends with the answer', async () => {
      const of = await question()
      await refund(of, AMOUNT)
      await answer(of.id)
      expect(await openKinds(of.id)).toEqual([])
      expect([await listed(of.id), await stornos(of.id)]).toEqual([null, 0])
    })

    /** Whether staff read its "Refund the whole" row on Tonight. */
    const onTonight = async (id: string) => {
      const read = await readTonight(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: { kind: 'user', userId: ownerId, sessionId: `ses_${ownerId}` },
      })
      if (!read.ok) throw new Error(read.code)
      return read.tonight.alerts.some(
        (alert) => alert.kind === 'payment_unconfirmed' && alert.subjectId === id,
      )
    }
    const unconfirmed = async (id: string) =>
      (
        await sql<{ id: string; done_at: string | null }>(
          `select id, done_at, done_by, via, next_repeat_at, raised_at, details
             from restro.alerts where subject_id = $1 and kind = 'payment_unconfirmed'`,
          [id],
        )
      ).map((row) => ({ ...row, done_at: row.done_at !== null }))

    it.each([
      ['held, then failed', { pending: true }],
      ['read as made, then failed', {}],
    ] as const)(
      'comes back once where the refund did not go through: %s (#1398)',
      async (_, first) => {
        const of = await question()
        await answer(of.id)
        const [asked] = await unconfirmed(of.id)
        await reading(of, [{ amountMinor: AMOUNT, ...first }])
        // Asked for already: nobody is asked to refund it a second time.
        expect(await unconfirmed(of.id)).toMatchObject([{ id: asked?.id, done_at: true }])
        expect(await blocksDisconnect()).toBe(false)

        await reading(of, [{ amountMinor: AMOUNT, failed: true }])
        // The same row, with the words and the silence it had, and not a second one.
        expect(await unconfirmed(of.id)).toEqual([asked])
        expect(await onTonight(of.id)).toBe(true)
        expect(await listed(of.id)).toMatchObject({ paidTwice: true })
        expect(await blocksDisconnect()).toBe(true)
        await reading(of, [{ amountMinor: AMOUNT, failed: true }])
        expect(await unconfirmed(of.id)).toEqual([asked])

        // Refunded again, it ends as it does the first time.
        await reading(of, [{ amountMinor: AMOUNT, failed: true }, { amountMinor: AMOUNT }])
        expect(await unconfirmed(of.id)).toMatchObject([{ id: asked?.id, done_at: true }])
        expect([await listed(of.id), await blocksDisconnect()]).toEqual([null, false])
      },
    )

    it('comes back where one of two refunds did not go through, and where it ended with the answer (#1398)', async () => {
      const of = await question()
      await reading(of, [{ amountMinor: 400 }, { amountMinor: 600, pending: true }])
      await answer(of.id)
      expect(await unconfirmed(of.id)).toMatchObject([{ done_at: true }])
      // A refund fails days later, mostly: tonight's list takes an earlier night's payment by its open row.
      await sql(`update restro.payments set service_date = service_date - 3 where id = $1`, [of.id])
      expect(await listed(of.id)).toBeNull()
      await reading(of, [{ amountMinor: 400 }, { amountMinor: 600, failed: true }])
      expect(await unconfirmed(of.id)).toMatchObject([
        { done_at: false, details: { paidTwice: true } },
      ])
      expect(await listed(of.id)).toMatchObject({ paidTwice: true, earlier: expect.any(String) })
    })

    it('cannot be changed afterwards, and brings no receipt', async () => {
      const of = await question()
      await answer(of.id)
      // The same answer again (a second press) changes nothing; another says what was answered.
      const noted = await stored(of.id)
      expect(await answer(of.id)).toMatchObject({ status: 'accepted' })
      for (const value of ['receipt_printed', 'no_receipt']) {
        expect(await answer(of.id, value), value).toMatchObject({
          status: 'refused',
          code: 'payment_answered',
        })
      }
      expect(await stored(of.id)).toEqual(noted)
      expect(await stored(of.id)).toMatchObject({ state: 'unconfirmed', reason: 'paid_twice' })
      expect((await night()).notBrought).toEqual([])
    })

    it('needs the permission the other answers need', async () => {
      const of = await question()
      const staff = await world.addUser('staff')
      expect(await answer(of.id, 'paid_twice', staff)).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await stored(of.id)).toMatchObject({ reason: 'close_refused' })
    })

    it('is refused for a bill that was asked about on a payment table', async () => {
      const id = await left()
      await claim(id)
      await moved(id)
      await closed(id, 'bill_changed')
      expect(await asked(id)).not.toHaveProperty('ownTable')
      expect(await answer(id)).toMatchObject({
        status: 'refused',
        code: 'payment_answer_not_asked',
      })
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
      expect(await openKinds(id)).toEqual(['payment_unconfirmed'])
    })

    it('the day counts it as a card charged, and not as waiting for an answer', async () => {
      const totals = async () => {
        const [day] = await sql<{ day: string }>(
          'select service_date::text as day from restro.sittings where id = $1',
          [sittingId],
        )
        const read = await withTenant(world.app, world.tenantId, (tx) =>
          serviceDayTotals(tx, world.venueId, day?.day as string),
        )
        return {
          payments: read.payments,
          capturedMinor: read.capturedMinor,
          paymentsUnconfirmed: read.paymentsUnconfirmed,
        }
      }
      const of = await question()
      const waiting = await totals()
      await answer(of.id)
      expect(await totals()).toEqual({
        ...waiting,
        paymentsUnconfirmed: waiting.paymentsUnconfirmed - 1,
      })
    })

    it('a failed refund of a payment answered otherwise brings nothing back (#1398)', async () => {
      const of = await question()
      await answer(of.id, 'receipt_printed')
      await reading(of, [{ amountMinor: AMOUNT, pending: true }])
      await reading(of, [{ amountMinor: AMOUNT, failed: true }])
      expect(await unconfirmed(of.id)).toMatchObject([{ done_at: true }])
    })
  })
})
