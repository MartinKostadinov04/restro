// The commands of a payment that closes the guests' whole bill on their own table (ticket #1465,
// D221), each asked on its own on a real Postgres, as the restro_app role: what a run that lost its
// turn, an older worker beside a new one, or a repeated job would send. The whole way, against the
// simulated POS, is `apps/worker/tests/whole-bill.test.ts`. Skipped without a database.

import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService, readLog, readPaymentDetail } from './index'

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
    await sql(`update restro.locks set holder = null where tenant_id = $1`, [world.tenantId])
    await sql(`update restro.payment_accounts set paying_paused_at = null where tenant_id = $1`, [
      world.tenantId,
    ])
  })

  /** A payment of the one line of the guests' bill, in `state`, its wait ending `endsInMs` from now. */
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
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6, $7, $8, $9, 0, 'EUR', 'sim-pay',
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
})
