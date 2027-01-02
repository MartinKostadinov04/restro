// The payment route's own rules (#111): the last check, pure; and on a real Postgres, as the
// restro_app role, who may answer an unconfirmed close. "Receipt printed" and "No receipt" are a
// manager's or an owner's (`money.follow_up`): staff without it, the worker and a second, different
// answer are refused, and the answer closes the payment's alert. Asked again when the items were
// not back after "No receipt" (#153), a second "No receipt" settles it stranded for staff; a move
// back's step carries the lines it moves, and only that step. The route itself runs in the worker's
// tests (apps/worker/tests/payment-route*.test.ts). Database part skipped without one.
// A property test edits the isolated bill as a waiter might (a line voided, moved back, repriced,
// its quantity changed, a sent order added) and checks the last check against the bill alone: it passes
// only the lines the guest confirmed, less the voided ones, and never asks for more than them. A
// second one (#112, F10) states each night's outcome from what the waiter did, not from the check's
// own counting: a line back on the real table at another price, another bill on the payment table,
// a part payment and a total off its lines among them.
// The recovery's commands (#112): an expired hold settles `released`, reason `expired`, closing
// both questions; a stuck payment tells Restro's team once; the provider's breaker pauses paying in
// the app and lifts it, with its alert, and never touches ordering.

import { createHash, randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ROLE_PERMISSIONS } from '../testing/old-permissions/list'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { SERVICE_TIMINGS } from '../timings'
import { PAYING_PAUSED_KIND, PAYMENT_STUCK_KIND, PAYMENT_STUCK_MS } from './alert-rules'
import { closedBreaker } from './breaker'
import { applyService, PaymentStepLinesSchema, type ServiceContext } from './index'
import {
  lastCheck,
  PAYMENT_TURN_SECONDS,
  PAYMENT_WRITE_PAUSE_MS,
  paymentTurnSeconds,
} from './pay-route'
import { BUDGET_WAIT_MS, LEASE_MARGIN_MS } from './send-timings'

describe("the real table's write turn", () => {
  it('lasts a whole move: three reads, the pause and the write, each with its turn at the POS', () => {
    const read = BUDGET_WAIT_MS + SERVICE_TIMINGS.readTimeoutMs
    const write = BUDGET_WAIT_MS + SERVICE_TIMINGS.writeTimeoutMs
    const move = 3 * read + PAYMENT_WRITE_PAUSE_MS + write + LEASE_MARGIN_MS
    expect(PAYMENT_TURN_SECONDS * 1_000).toBeGreaterThanOrEqual(move)
    // It follows the timings.
    const slower = { ...SERVICE_TIMINGS, writeTimeoutMs: SERVICE_TIMINGS.writeTimeoutMs + 30_000 }
    expect(paymentTurnSeconds(slower)).toBe(PAYMENT_TURN_SECONDS + 30)
  })
})

describe('the last check', () => {
  const confirmed = [
    { pos: 'L1', quantity: '2.000000', amountMinor: 1_000 },
    { pos: 'L2', quantity: '1.000000', amountMinor: 450 },
  ]
  const bill = (
    lines = [
      { quantity: '2', amountMinor: 1_000 },
      { quantity: '1', amountMinor: 450 },
    ],
  ) => ({
    bills: 1,
    totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
    paidMinor: 0,
    lines,
  })
  const check = (input: Partial<Parameters<typeof lastCheck>[0]>) =>
    lastCheck({ confirmed, isolated: bill(), real: [], partialCapture: true, ...input })

  it('passes exactly the confirmed lines and amounts, however the POS writes the quantity', () => {
    expect(check({})).toEqual({ ok: true, foundMinor: 1_450, voided: 0, found: [0, 1] })
  })

  it('closes nothing when only a free line is left after a void', () => {
    const lines = [
      { pos: 'L1', quantity: '2', amountMinor: 1_000 },
      { pos: 'L2', quantity: '1', amountMinor: 0 },
    ]
    expect(
      check({ confirmed: lines, isolated: bill([{ quantity: '1', amountMinor: 0 }]) }),
    ).toEqual({ ok: false, why: 'no_lines' })
  })

  it('never calls a confirmed line with no POS reference voided', () => {
    const lines = [
      { pos: null, quantity: '1', amountMinor: 450 },
      { pos: 'L1', quantity: '2', amountMinor: 1_000 },
    ]
    expect(
      check({ confirmed: lines, isolated: bill([{ quantity: '2', amountMinor: 1_000 }]) }),
    ).toEqual({ ok: false, why: 'line_missing' })
  })

  it('fails a closed bill, a part-paid one, a total off its lines, and a line slipped in', () => {
    expect(check({ isolated: null })).toEqual({ ok: false, why: 'no_bill' })
    expect(check({ isolated: { ...bill(), bills: 2 } })).toEqual({
      ok: false,
      why: 'several_bills',
    })
    expect(check({ isolated: { ...bill(), paidMinor: 100 } })).toEqual({
      ok: false,
      why: 'part_paid',
    })
    expect(check({ isolated: { ...bill(), totalMinor: 1_300 } })).toEqual({
      ok: false,
      why: 'total_changed',
    })
    const slipped = bill([
      { quantity: '2', amountMinor: 1_000 },
      { quantity: '1', amountMinor: 450 },
      { quantity: '1', amountMinor: 450 },
    ])
    expect(check({ isolated: slipped })).toEqual({ ok: false, why: 'extra_line' })
    // The same line at another price is another line.
    const repriced = bill([
      { quantity: '2', amountMinor: 900 },
      { quantity: '1', amountMinor: 450 },
    ])
    expect(check({ isolated: repriced })).toEqual({ ok: false, why: 'extra_line' })
  })

  it('lowers the amount only for a line a fresh read of the real table shows voided', () => {
    const short = bill([{ quantity: '1', amountMinor: 450 }])
    // The voided line (the first) is not among those the POS closes.
    expect(check({ isolated: short })).toEqual({ ok: true, foundMinor: 450, voided: 1, found: [1] })
    // Still on the real table, or one just like it: not voided, moved back or somewhere else.
    expect(
      check({ isolated: short, real: [{ pos: 'L1', quantity: '1', amountMinor: 1 }] }),
    ).toEqual({
      ok: false,
      why: 'line_missing',
    })
    expect(
      check({ isolated: short, real: [{ pos: 'L9', quantity: '2', amountMinor: 1_000 }] }),
    ).toEqual({ ok: false, why: 'line_missing' })
    expect(check({ isolated: short, partialCapture: false })).toEqual({
      ok: false,
      why: 'partial_not_supported',
    })
  })

  it('passes, under any waiter edit, only the confirmed lines less the voided, never more', () => {
    const line = fc.record({
      quantity: fc.constantFrom('1', '2', '0.5'),
      amountMinor: fc.integer({ min: 1, max: 3_000 }),
    })
    /** What a waiter did to a confirmed line before the last check. */
    const fate = fc.constantFrom('kept', 'voided', 'moved_back', 'repriced', 'requantified')
    type Line = { readonly quantity: string; readonly amountMinor: number }
    const key = (l: Line) => `${Number(l.quantity)}:${l.amountMinor}`
    const counts = (lines: readonly Line[]) => {
      const found = new Map<string, number>()
      for (const l of lines) found.set(key(l), (found.get(key(l)) ?? 0) + 1)
      return found
    }
    const sum = (lines: readonly Line[]) => lines.reduce((total, l) => total + l.amountMinor, 0)
    fc.assert(
      fc.property(
        fc.array(fc.tuple(line, fate), { minLength: 1, maxLength: 4 }),
        fc.array(line, { maxLength: 2 }),
        fc.boolean(),
        (picked, added, partialCapture) => {
          const confirmed = picked.map(([l], index) => ({ pos: `L${index}`, ...l }))
          const lines: Line[] = [
            ...picked.flatMap(([l, f]): Line[] => {
              // A kept line in the POS's own writing of its quantity.
              if (f === 'kept') return [{ ...l, quantity: Number(l.quantity).toFixed(6) }]
              if (f === 'repriced') return [{ ...l, amountMinor: l.amountMinor + 1 }]
              if (f === 'requantified') return [{ ...l, quantity: l.quantity === '1' ? '2' : '1' }]
              return []
            }),
            ...added,
          ]
          const real = picked.flatMap(([l, f], index) =>
            f === 'moved_back' ? [{ pos: `L${index}`, ...l }] : [],
          )
          const result = lastCheck({
            confirmed,
            isolated: { bills: 1, totalMinor: sum(lines), paidMinor: 0, lines },
            real,
            partialCapture,
          })
          // The outcome from the bill alone: no line the guest did not confirm, and every missing
          // one gone from the real table too (voided), where the provider captures less.
          const want = counts(confirmed)
          const have = counts(lines)
          const extra = [...have].some(([k, n]) => n > (want.get(k) ?? 0))
          const missing = [...want].filter(([k, n]) => n > (have.get(k) ?? 0))
          const voided = missing.reduce((total, [k, n]) => total + n - (have.get(k) ?? 0), 0)
          const realKeys = new Set(real.map(key))
          // The confirmed lines the bill holds, in order: those the POS closes.
          const left = counts(lines)
          const found = confirmed.flatMap((l, index) => {
            const open = left.get(key(l)) ?? 0
            if (open === 0) return []
            left.set(key(l), open - 1)
            return [index]
          })
          if (lines.length === 0) expect(result).toEqual({ ok: false, why: 'no_bill' })
          else if (extra) expect(result).toEqual({ ok: false, why: 'extra_line' })
          else if (voided === 0)
            expect(result).toEqual({ ok: true, foundMinor: sum(lines), voided, found })
          else if (missing.some(([k]) => realKeys.has(k))) {
            expect(result).toEqual({ ok: false, why: 'line_missing' })
          } else if (!partialCapture) {
            expect(result).toEqual({ ok: false, why: 'partial_not_supported' })
          } else expect(result).toEqual({ ok: true, foundMinor: sum(lines), voided, found })
          // Never more than the guest confirmed.
          if (result.ok) expect(result.foundMinor).toBeLessThanOrEqual(sum(confirmed))
        },
      ),
      { numRuns: 500 },
    )
  })

  it('gives each night the outcome of what the waiter did, bill by bill (F10)', () => {
    /**
     * What a waiter did to a confirmed line: kept it, voided it, moved it back to the real table
     * (as it was, or at another price), put a twin of it on the real table and voided it, repriced
     * it or changed its quantity on the payment table.
     */
    const fate = fc.constantFrom(
      'kept',
      'voided',
      'moved_back',
      'moved_back_repriced',
      'twin_on_real',
      'repriced',
      'requantified',
    )
    /** What happened to the payment table's bill as a whole. */
    const whole = fc.constantFrom('none', 'second_bill', 'part_paid', 'total_off')
    type Line = { readonly quantity: string; readonly amountMinor: number }
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom('1', '2', '0.5'), fc.nat({ max: 99 }), fate), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.nat({ max: 2 }),
        whole,
        fc.boolean(),
        (picked, added, bill, partialCapture) => {
          // Each confirmed line's amount is its own (a multiple of 10, unique by position): a
          // repriced one ends in 1, an added sent order in 5, nothing on the real table's noise in 7.
          const confirmed = picked.map(([quantity, cents], index) => ({
            pos: `L${index}`,
            quantity,
            amountMinor: (index + 1) * 1_000 + cents * 10,
          }))
          const fates = picked.map(([, , f]) => f)
          const lines: Line[] = [
            ...confirmed.flatMap((l, index): Line[] => {
              const f = fates[index]
              if (f === 'kept')
                return [{ quantity: Number(l.quantity).toFixed(6), amountMinor: l.amountMinor }]
              if (f === 'repriced')
                return [{ quantity: l.quantity, amountMinor: l.amountMinor + 1 }]
              if (f === 'requantified') {
                return [{ quantity: l.quantity === '1' ? '2' : '1', amountMinor: l.amountMinor }]
              }
              return []
            }),
            ...Array.from({ length: added }, (_, n) => ({
              quantity: '1',
              amountMinor: 105 + n * 10,
            })),
          ]
          const real = [
            { pos: 'R9', quantity: '1', amountMinor: 77 },
            ...confirmed.flatMap((l, index) => {
              const f = fates[index]
              if (f === 'moved_back') return [l]
              if (f === 'moved_back_repriced') return [{ ...l, amountMinor: l.amountMinor + 3 }]
              if (f === 'twin_on_real') return [{ ...l, pos: `T${index}` }]
              return []
            }),
          ]
          const linesMinor = lines.reduce((total, l) => total + l.amountMinor, 0)
          const result = lastCheck({
            confirmed,
            isolated: {
              bills: bill === 'second_bill' ? 2 : 1,
              totalMinor: linesMinor + (bill === 'total_off' ? 50 : 0),
              paidMinor: bill === 'part_paid' ? 100 : 0,
              lines,
            },
            real,
            partialCapture,
          })
          const keptMinor = confirmed
            .filter((_, index) => fates[index] === 'kept')
            .reduce((total, l) => total + l.amountMinor, 0)
          const missing = fates.filter((f) => f !== 'kept').length
          const onReal = fates.some(
            (f) => f === 'moved_back' || f === 'moved_back_repriced' || f === 'twin_on_real',
          )
          const changed = fates.some((f) => f === 'repriced' || f === 'requantified')
          // The lines the POS closes are the kept ones, by their place among the confirmed.
          const found = confirmed.flatMap((_, index) => (fates[index] === 'kept' ? [index] : []))
          let want: ReturnType<typeof lastCheck>
          if (lines.length === 0) want = { ok: false, why: 'no_bill' }
          else if (bill === 'second_bill') want = { ok: false, why: 'several_bills' }
          else if (bill === 'part_paid') want = { ok: false, why: 'part_paid' }
          else if (bill === 'total_off') want = { ok: false, why: 'total_changed' }
          else if (changed || added > 0) want = { ok: false, why: 'extra_line' }
          else if (missing === 0) want = { ok: true, foundMinor: keptMinor, voided: 0, found }
          else if (onReal) want = { ok: false, why: 'line_missing' }
          else if (!partialCapture) want = { ok: false, why: 'partial_not_supported' }
          else want = { ok: true, foundMinor: keptMinor, voided: missing, found }
          expect(result).toEqual(want)
        },
      ),
      { numRuns: 500 },
    )
  })
})

// Repair-review hot spot 8 (RR-11): the POS's own amounts are signed (a discount line is
// negative, `BillLineSchema`), and `pay.start` takes a pick whose lines sum above zero, discount
// lines among them. The last check must then answer, pass or fail, and never throw: a throw
// leaves the payment `isolated` with the card held and nothing to release it.
describe('the last check on a bill with a discount line (signed POS amounts)', () => {
  const positive = fc.record({
    quantity: fc.constantFrom('1', '2'),
    amountMinor: fc.integer({ min: 1, max: 3_000 }),
  })
  const discount = fc.record({
    quantity: fc.constant('1'),
    amountMinor: fc.integer({ min: -3_000, max: -1 }),
  })

  it('passes the confirmed lines, a discount among them, for their signed sum', () => {
    fc.assert(
      fc.property(
        fc.array(positive, { minLength: 1, maxLength: 4 }),
        fc.array(discount, { minLength: 1, maxLength: 2 }),
        (lines, discounts) => {
          const all = [...lines, ...discounts]
          const signed = all.reduce((sum, line) => sum + line.amountMinor, 0)
          fc.pre(signed > 0)
          const confirmed = all.map((line, index) => ({ pos: `L${index}`, ...line }))
          let result: ReturnType<typeof lastCheck> | Error
          try {
            result = lastCheck({
              confirmed,
              isolated: { bills: 1, totalMinor: signed, paidMinor: 0, lines: all },
              real: [],
              partialCapture: true,
            })
          } catch (error) {
            result = error as Error
          }
          expect(result).toEqual({
            ok: true,
            foundMinor: signed,
            voided: 0,
            found: all.map((_, index) => index),
          })
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe.skipIf(!hasDatabase)('answering an unconfirmed close (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let managerId: string
  let staffId: string
  let sittingId: string

  beforeAll(async () => {
    world = await openServiceWorld('pay-route')
    ownerId = await world.addUser('owner')
    managerId = await world.addUser('member')
    await world.addStaff(DEFAULT_ROLE_PERMISSIONS.manager, managerId)
    staffId = await world.addUser('member')
    await world.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, staffId)
    sittingId = await world.openSitting(world.tables[0] as string)
  })

  afterAll(async () => {
    await world?.close()
  })

  const user = (userId: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: 'session-1' },
    jobId: `pay-route-${randomUUID()}`,
    via: 'tonight',
  })
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `pay-route-worker-${randomUUID()}`,
  })

  /**
   * A card payment whose close the POS didn't confirm, with its open staff alert; or one whose
   * items were not back after "No receipt" (`lines_not_back`, #153), its close attempted.
   */
  async function unconfirmed(
    reason: 'close_unknown' | 'lines_not_back' = 'close_unknown',
  ): Promise<{ id: string; alertId: string }> {
    const id = newId('py')
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, currency, provider_kind, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', 'unconfirmed', $7,
          $6, 1450, 'EUR', 'sim-pay', now(), 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        world.tables[0],
        sittingId,
        createHash('sha256').update(id).digest('hex'),
        reason,
      ],
    )
    await world.owner.query(
      `insert into restro.payment_steps
         (tenant_id, venue_id, payment_id, step, outcome, answer, source, actor, job_id)
       values ($1, $2, $3, 'payAndClose', 'attempting', null, 'worker', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, id],
    )
    const alertId = newId('al')
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, current_date, $5, 'venue', $4, 'money.follow_up',
          '{}'::jsonb, 'restro', 'system', 'test-seed')`,
      [
        alertId,
        world.tenantId,
        world.venueId,
        id,
        reason === 'close_unknown' ? 'payment_unconfirmed' : 'payment_lines_not_back',
      ],
    )
    return { id, alertId }
  }

  const answer = (
    context: ServiceContext,
    paymentId: string,
    value: string,
    answering: 'close' | 'lines_not_back' = 'close',
  ) =>
    applyService(
      world.app,
      { type: 'payment.answer', paymentId, answering, answer: value },
      context,
    )

  const stored = async (id: string, alertId: string) => ({
    payment: (
      await world.owner.query<{ state: string; reason: string | null }>(
        'select state, reason from restro.payments where id = $1',
        [id],
      )
    ).rows[0],
    alertDone:
      (
        await world.owner.query<{ done_at: Date | null }>(
          'select done_at from restro.alerts where id = $1',
          [alertId],
        )
      ).rows[0]?.done_at !== null,
  })

  it('refuses staff without money.follow_up, and the worker', async () => {
    const { id, alertId } = await unconfirmed()
    expect((await answer(user(staffId), id, 'receipt_printed')).result).toMatchObject({
      status: 'refused',
      code: 'permission_denied',
    })
    expect((await answer(worker(), id, 'receipt_printed')).result).toMatchObject({
      status: 'refused',
      code: 'origin_not_allowed',
    })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'close_unknown' },
      alertDone: false,
    })
  })

  it('takes a manager’s "Receipt printed", closes the alert and logs the answer', async () => {
    const { id, alertId } = await unconfirmed()
    const { result } = await answer(user(managerId), id, 'receipt_printed')
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'receipt_printed' },
      alertDone: true,
    })
    const log = await world.owner.query<{ from_state: string; to_state: string }>(
      `select from_state, to_state from restro.log_entries
        where kind = 'payment.answered' and payment_id = $1`,
      [id],
    )
    expect(log.rows).toEqual([{ from_state: 'close_unknown', to_state: 'receipt_printed' }])
    // The same answer again changes nothing; a different one is refused.
    expect((await answer(user(ownerId), id, 'receipt_printed')).result).toMatchObject({
      status: 'accepted',
      details: { changed: false },
    })
    expect((await answer(user(ownerId), id, 'no_receipt')).result).toMatchObject({
      status: 'refused',
      code: 'payment_answered',
    })
  })

  it('refuses "Paid twice" where the bill was not left on the guests’ own table (D221)', async () => {
    const { id, alertId } = await unconfirmed()
    expect((await answer(user(managerId), id, 'paid_twice')).result).toMatchObject({
      status: 'refused',
      code: 'payment_answer_not_asked',
    })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'close_unknown' },
      alertDone: false,
    })
  })

  it('takes an owner’s "No receipt"', async () => {
    const { id, alertId } = await unconfirmed()
    const { result } = await answer(user(ownerId), id, 'no_receipt')
    expect(result.status).toBe('accepted')
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'no_receipt' },
      alertDone: true,
    })
  })

  it('takes "Receipt printed" when the items were not back after "No receipt"', async () => {
    const { id, alertId } = await unconfirmed('lines_not_back')
    const { result } = await answer(user(managerId), id, 'receipt_printed', 'lines_not_back')
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'receipt_printed' },
      alertDone: true,
    })
    expect((await answer(user(ownerId), id, 'no_receipt', 'lines_not_back')).result).toMatchObject({
      status: 'refused',
      code: 'payment_answered',
    })
  })

  it('takes a second "No receipt": released and stranded, no move back; another tap refused', async () => {
    const { id, alertId } = await unconfirmed('lines_not_back')
    const { result } = await answer(user(managerId), id, 'no_receipt', 'lines_not_back')
    expect(result).toMatchObject({
      status: 'accepted',
      details: { changed: true, state: 'cancelling' },
    })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'cancelling', reason: 'stranded' },
      alertDone: true,
    })
    const raised = await world.owner.query<{ kind: string; permission: string }>(
      `select kind, permission from restro.alerts where subject_id = $1 and done_at is null`,
      [id],
    )
    expect(raised.rows).toEqual([{ kind: 'payment_stranded', permission: 'calls.see' }])
    const log = await world.owner.query<{ from_state: string; to_state: string }>(
      `select from_state, to_state, details->>'answering' as answering from restro.log_entries
        where kind = 'payment.answered' and payment_id = $1`,
      [id],
    )
    expect(log.rows).toEqual([
      { from_state: 'lines_not_back', to_state: 'no_receipt', answering: 'lines_not_back' },
    ])
    for (const answering of ['lines_not_back', 'close'] as const) {
      expect((await answer(user(ownerId), id, 'no_receipt', answering)).result).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect((await answer(user(ownerId), id, 'receipt_printed', answering)).result).toMatchObject({
        status: 'refused',
        code: 'payment_answered',
      })
    }
  })

  it('never takes a late answer to the close for the second question, nor the second unasked', async () => {
    // A second manager, a retry or an old push answering the close once the second is asked.
    const { id, alertId } = await unconfirmed('lines_not_back')
    expect((await answer(user(ownerId), id, 'no_receipt')).result).toMatchObject({
      status: 'accepted',
      details: { changed: false },
    })
    expect((await answer(user(ownerId), id, 'receipt_printed')).result).toMatchObject({
      status: 'refused',
      code: 'payment_answered',
    })
    expect(await stored(id, alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'lines_not_back' },
      alertDone: false,
    })
    // The second question before it is asked.
    const first = await unconfirmed()
    for (const value of ['no_receipt', 'receipt_printed']) {
      expect((await answer(user(ownerId), first.id, value, 'lines_not_back')).result).toMatchObject(
        { status: 'refused', code: 'payment_not_asked' },
      )
    }
    expect(await stored(first.id, first.alertId)).toEqual({
      payment: { state: 'unconfirmed', reason: 'close_unknown' },
      alertDone: false,
    })
  })

  it('records a move back’s lines on its attempting step only, and reads them back typed', async () => {
    const { id } = await unconfirmed()
    const lines = [
      { pos: '9100003', quantity: '2', amountMinor: 2200 },
      { pos: '9100004', quantity: '0.5', amountMinor: -300 },
    ]
    const step = (fields: Record<string, unknown>) =>
      applyService(
        world.app,
        {
          type: 'payment.step',
          paymentId: id,
          step: 'undoIsolate',
          outcome: 'attempting',
          answer: null,
          idempotencyKey: `${id}-undo`,
          ...fields,
        },
        worker(),
      )
    expect((await step({ lines })).result).toMatchObject({ status: 'accepted' })
    // Only a move back, before its call: anywhere else they are refused and nothing is written.
    for (const fields of [
      { outcome: 'done', lines },
      { step: 'payAndClose', idempotencyKey: `${id}-close`, lines },
      { lines: [] },
    ]) {
      expect((await step(fields)).result).toMatchObject({
        status: 'refused',
        code: 'invalid_command',
      })
    }
    expect((await step({ outcome: 'done', answer: null })).result).toMatchObject({
      status: 'accepted',
    })
    const rows = (
      await world.owner.query<{ step: string; outcome: string; lines: unknown }>(
        `select step, outcome, lines from restro.payment_steps
          where payment_id = $1 and step = 'undoIsolate' order by seq`,
        [id],
      )
    ).rows
    expect(rows.map((row) => [row.outcome, row.lines === null])).toEqual([
      ['attempting', false],
      ['done', true],
    ])
    expect(PaymentStepLinesSchema.parse(rows[0]?.lines)).toEqual(lines)
  })

  // The account a payment's hold is asked at, written before the provider is asked (#1287).
  describe('the provider account a hold is asked at', () => {
    const step = (id: string, fields: Record<string, unknown>) =>
      applyService(
        world.app,
        {
          type: 'payment.step',
          paymentId: id,
          step: 'createHold',
          outcome: 'attempting',
          answer: null,
          idempotencyKey: `${id}:hold`,
          ...fields,
        },
        worker(),
      )
    const kept = async (id: string) => ({
      account: (
        await world.owner.query<{ provider_account_ref: string | null }>(
          'select provider_account_ref from restro.payments where id = $1',
          [id],
        )
      ).rows[0]?.provider_account_ref,
      steps: (
        await world.owner.query<{ step: string; outcome: string }>(
          'select step, outcome from restro.payment_steps where payment_id = $1 order by seq',
          [id],
        )
      ).rows.map((row) => `${row.step}:${row.outcome}`),
    })

    it('is written with the step, takes the same one again and refuses another', async () => {
      const id = await payment('priced')
      expect((await step(id, { providerAccountRef: 'acct_a' })).result).toMatchObject({
        status: 'accepted',
      })
      expect(await kept(id)).toEqual({ account: 'acct_a', steps: ['createHold:attempting'] })

      expect((await step(id, { providerAccountRef: 'acct_a' })).result).toMatchObject({
        status: 'accepted',
      })
      const twice = {
        account: 'acct_a',
        steps: ['createHold:attempting', 'createHold:attempting'],
      }
      expect(await kept(id)).toEqual(twice)

      const other = (await step(id, { providerAccountRef: 'acct_b' })).result
      expect(other).toMatchObject({ status: 'refused', code: 'provider_account_differs' })
      // The answer names neither account: it reaches the worker's log.
      expect(JSON.stringify(other)).not.toMatch(/acct_/)
      expect(await kept(id)).toEqual(twice)
    })

    it('stays as it is through a step that names none', async () => {
      const id = await payment('priced')
      await step(id, { providerAccountRef: 'acct_a' })
      expect((await step(id, { outcome: 'done' })).result).toMatchObject({ status: 'accepted' })
      expect(await kept(id)).toEqual({
        account: 'acct_a',
        steps: ['createHold:attempting', 'createHold:done'],
      })
    })

    it.each<[string, Record<string, unknown>]>([
      ['another outcome', { outcome: 'done' }],
      ['another step', { step: 'release' }],
      ['a text no provider account has', { providerAccountRef: 'acct a' }],
    ])('is refused on %s, with nothing written', async (_what, fields) => {
      const id = await payment('priced')
      expect((await step(id, { providerAccountRef: 'acct_a', ...fields })).result).toMatchObject({
        status: 'refused',
        code: 'invalid_command',
      })
      expect(await kept(id)).toEqual({ account: null, steps: [] })
    })

    // One account per payment: every card of a group payment is asked at the first card's (D213).
    describe('a card of a group payment', () => {
      const hold = async (paymentId: string) => {
        const id = newId('ph')
        await world.owner.query(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, currency,
              provider_kind, source, actor, job_id)
           values ($1, $2, $3, $4, 'requested', $5, 500, 'EUR', 'sim-pay', 'restro', 'system', 'test-seed')`,
          [
            id,
            world.tenantId,
            world.venueId,
            paymentId,
            createHash('sha256').update(id).digest('hex'),
          ],
        )
        return id
      }
      const accountOfHold = async (id: string) =>
        (
          await world.owner.query<{ provider_account_ref: string | null }>(
            'select provider_account_ref from restro.payment_holds where id = $1',
            [id],
          )
        ).rows[0]?.provider_account_ref

      it("keeps its own account and gives the payment the first card's", async () => {
        const id = await payment('awaiting_guest')
        const [first, second] = [await hold(id), await hold(id)]
        const ask = async (holdId: string, providerAccountRef: string) =>
          (await step(id, { holdId, providerAccountRef, idempotencyKey: `${holdId}:hold` })).result
        expect(await ask(first, 'acct_a')).toMatchObject({ status: 'accepted' })
        expect(await accountOfHold(first)).toBe('acct_a')
        expect((await kept(id)).account).toBe('acct_a')

        // A new guest's card is never asked for at another account while others stand at the first.
        expect(await ask(second, 'acct_b')).toMatchObject({
          status: 'refused',
          code: 'provider_account_differs',
        })
        expect(await accountOfHold(second)).toBeNull()
        expect(await ask(second, 'acct_a')).toMatchObject({ status: 'accepted' })
        expect(await accountOfHold(second)).toBe('acct_a')
      })

      it('leaves a payment whose earlier card was asked for with no account without one', async () => {
        const id = await payment('awaiting_guest')
        const [first, second] = [await hold(id), await hold(id)]
        await step(id, { holdId: first, idempotencyKey: `${first}:hold` })
        await step(id, {
          holdId: second,
          providerAccountRef: 'acct_b',
          idempotencyKey: `${second}:hold`,
        })
        expect((await kept(id)).account).toBeNull()
        expect(await accountOfHold(second)).toBe('acct_b')
      })

      it("refuses a card that is not the payment's, with nothing written", async () => {
        const id = await payment('priced')
        expect(
          (await step(id, { holdId: newId('ph'), providerAccountRef: 'acct_a' })).result,
        ).toMatchObject({ status: 'refused', code: 'payment_missing' })
        expect(await kept(id)).toEqual({ account: null, steps: [] })
      })
    })
  })

  // A guest is asked for another card in place of a refused one only when nothing can still be taken
  // from the first. Core judges it by that card's own rows, never by the worker's word (#1290).
  describe('one card of a group payment, refused for good', () => {
    type Row = readonly ['capture' | 'release', string, string | null]
    const UNANSWERED: readonly Row[] = [
      ['capture', 'attempting', null],
      ['capture', 'unknown', 'not_landed'],
      ['capture', 'attempting', null],
      ['capture', 'refused', 'capture_refused'],
    ]
    /** A covered group payment before its close, with two cards held. */
    async function twoCards() {
      const id = await payment('checked')
      await world.owner.query(
        `update restro.payments
            set shared_minor = 1450, amount_minor = null, tip_minor = 0, gathering_ends_at = now()
          where id = $1`,
        [id],
      )
      return { id, cards: [await card(id, 950), await card(id, 500)] as const }
    }
    async function card(paymentId: string, amountMinor: number) {
      const id = newId('ph')
      await world.owner.query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, currency,
            provider_kind, provider_payment_ref, source, actor, job_id)
         values ($1, $2, $3, $4, 'held', $5, $6, 'EUR', 'sim-pay', $1, 'restro', 'system', 'test-seed')`,
        [
          id,
          world.tenantId,
          world.venueId,
          paymentId,
          createHash('sha256').update(id).digest('hex'),
          amountMinor,
        ],
      )
      return id
    }
    async function record(paymentId: string, holdId: string, rows: readonly Row[]) {
      for (const [step, outcome, answer] of rows) {
        const { result } = await applyService(
          world.app,
          {
            type: 'payment.step',
            paymentId,
            holdId,
            step,
            outcome,
            answer,
            idempotencyKey: `${holdId}:${step}`,
            lines: null,
            providerAccountRef: null,
          } as Parameters<typeof applyService>[1],
          worker(),
        )
        expect(result).toMatchObject({ status: 'accepted' })
      }
    }
    const refuse = async (paymentId: string, holdId: string) =>
      (
        await applyService(
          world.app,
          {
            type: 'share.hold_captured',
            paymentId,
            holdId,
            outcome: 'refused',
            capturedMinor: null,
            code: 'capture_refused',
          },
          worker(),
        )
      ).result
    const at = async (paymentId: string, holdId: string) =>
      (
        await world.owner.query(
          `select p.state, p.reason, h.state as hold, h.reason as why
             from restro.payments p join restro.payment_holds h on h.payment_id = p.id
            where p.id = $1 and h.id = $2`,
          [paymentId, holdId],
        )
      ).rows[0]

    it.each<[string, readonly Row[], readonly Row[]]>([
      ['nothing after it', [], []],
      ['a release only asked for', [['release', 'attempting', null]], []],
      [
        'a release that was refused',
        [
          ['release', 'attempting', null],
          ['release', 'refused', 'access_lost'],
        ],
        [],
      ],
      [
        'a release that did not land',
        [
          ['release', 'attempting', null],
          ['release', 'unknown', 'not_landed'],
        ],
        [],
      ],
      ["another card's hold gone", [], [...UNANSWERED, ['capture', 'unknown', 'gone']]],
      [
        "another card's hold released",
        [],
        [
          ['release', 'attempting', null],
          ['release', 'done', null],
        ],
      ],
    ])(
      'an attempt of it unanswered, and %s: no new card is asked for',
      async (_what, own, others) => {
        const { id, cards } = await twoCards()
        await record(id, cards[0], [...UNANSWERED, ...own])
        await record(id, cards[1], others)
        expect(await refuse(id, cards[0])).toMatchObject({
          status: 'refused',
          code: 'capture_unanswered',
        })
        expect(await at(id, cards[0])).toEqual({
          state: 'checked',
          reason: null,
          hold: 'held',
          why: null,
        })
      },
    )

    it.each<[string, readonly Row[], string]>([
      [
        'its release confirmed',
        [
          ['release', 'attempting', null],
          ['release', 'done', null],
        ],
        'released',
      ],
      [
        'its release read back as landed',
        [
          ['release', 'attempting', null],
          ['release', 'unknown', 'landed'],
        ],
        'released',
      ],
      // Gone covers a payment whose card form still takes a card (#1215): it is cancelled as ever.
      ['its hold read as gone', [['capture', 'unknown', 'gone']], 'releasing'],
    ])('an attempt of it unanswered, and %s: the refusal stands', async (_what, own, to) => {
      const { id, cards } = await twoCards()
      await record(id, cards[0], [...UNANSWERED, ...own])
      expect(await refuse(id, cards[0])).toMatchObject({
        status: 'accepted',
        details: { holdState: to, reason: 'share_short' },
      })
      expect(await at(id, cards[0])).toEqual({
        state: 'checked',
        reason: 'share_short',
        hold: to,
        why: 'capture_refused',
      })
      const { rows } = await world.owner.query(
        `select from_state, to_state, reason from restro.log_entries
            where payment_id = $1 and kind = 'payment.hold' order by seq`,
        [id],
      )
      // The Log says what is true: never "still to be let go" of a hold already let go.
      expect(rows).toEqual([{ from_state: 'held', to_state: to, reason: 'capture_refused' }])
    })

    it('every attempt of it answered: the refusal stands, its hold still to be let go, whatever another card waits for', async () => {
      const { id, cards } = await twoCards()
      await record(id, cards[0], [
        ['capture', 'attempting', null],
        ['capture', 'refused', 'capture_refused'],
      ])
      await record(id, cards[1], UNANSWERED)
      expect(await refuse(id, cards[0])).toMatchObject({ status: 'accepted' })
      expect(await at(id, cards[0])).toEqual({
        state: 'checked',
        reason: 'share_short',
        hold: 'releasing',
        why: 'capture_refused',
      })
    })
  })

  /** A payment in `state` with no lines, unsettled unless `settled`. */
  async function payment(state: string, reason: string | null = null): Promise<string> {
    const id = newId('py')
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, currency, provider_kind, source, actor, job_id)
       values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6, $7,
          $8, 1450, 'EUR', 'sim-pay', 'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        world.tables[0],
        sittingId,
        state,
        reason,
        createHash('sha256').update(id).digest('hex'),
      ],
    )
    return id
  }
  const expired = (id: string) =>
    applyService(
      world.app,
      { type: 'payment.expired', paymentId: id, status: 'released' },
      worker(),
    )
  const openAlerts = async (id: string) =>
    (
      await world.owner.query<{ kind: string }>(
        `select kind from restro.alerts where subject_id = $1 and done_at is null order by kind`,
        [id],
      )
    ).rows.map((row) => row.kind)

  // The way a refused access takes when "never to be charged" could not be recorded first (#1290).
  it.each([
    [
      'a refused access blames no card',
      'access_lost',
      { reason: 'access_refused', providerKind: 'sim-pay' },
    ],
    ['a refused card says no more than that', 'card_declined', {}],
  ] as const)(
    'a capture refused before the close always tells the table: %s',
    async (_what, code, said) => {
      const id = await payment('checked')
      const { result } = await applyService(
        world.app,
        { type: 'payment.captured', paymentId: id, outcome: 'refused', capturedMinor: null, code },
        worker(),
      )
      expect(result).toMatchObject({
        status: 'accepted',
        details: { state: 'isolated', why: code },
      })
      expect(await openAlerts(id)).toEqual(['payment_check_failed'])
      const { rows } = await world.owner.query(
        `select details->>'reason' as reason, details->>'providerKind' as "providerKind"
         from restro.alerts where subject_id = $1`,
        [id],
      )
      expect(rows).toEqual([{ reason: null, providerKind: null, ...said }])
    },
  )

  it('settles an expired hold released, reason expired, closing both questions, and logs it', async () => {
    const { id } = await unconfirmed('lines_not_back')
    // The close's question was left open beside the second one.
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, current_date, 'payment_unconfirmed', 'venue', $4, 'money.follow_up',
          '{}'::jsonb, 'restro', 'system', 'test-seed')`,
      [newId('al'), world.tenantId, world.venueId, id],
    )
    expect(await openAlerts(id)).toEqual(['payment_lines_not_back', 'payment_unconfirmed'])
    expect((await expired(id)).result).toMatchObject({
      status: 'accepted',
      details: { changed: true, state: 'released' },
    })
    const row = (
      await world.owner.query<{ state: string; reason: string; kept: boolean }>(
        `select state, reason, retain_until > now() + interval '17 months' as kept
           from restro.payments where id = $1`,
        [id],
      )
    ).rows[0]
    expect(row).toEqual({ state: 'released', reason: 'expired', kept: true })
    // Both questions closed; the owners and the team are told the hold ran out unanswered.
    expect(await openAlerts(id)).toEqual(['payment_hold_expired'])
    const told = (
      await world.owner.query<{ permission: string; audience: string }>(
        `select permission, audience from restro.alerts
          where subject_id = $1 and kind = 'payment_hold_expired'`,
        [id],
      )
    ).rows
    expect(told).toEqual([{ permission: 'payments.todo_see', audience: 'venue' }])
    const log = await world.owner.query<{ to_state: string; reason: string; closed: string }>(
      `select to_state, reason, details->>'questionClosed' as closed from restro.log_entries
        where kind = 'payment.state' and payment_id = $1`,
      [id],
    )
    expect(log.rows).toEqual([
      {
        to_state: 'released',
        reason: 'expired',
        closed: 'payment_unconfirmed,payment_lines_not_back',
      },
    ])
    // Again: nothing changes.
    expect((await expired(id)).result).toMatchObject({ details: { changed: false } })
  })

  it('leaves an answered payment and one whose lines moved to the route', async () => {
    const { id } = await unconfirmed()
    await answer(user(managerId), id, 'receipt_printed')
    expect((await expired(id)).result).toMatchObject({
      status: 'accepted',
      details: { changed: false, state: 'unconfirmed' },
    })
    const moved = await payment('isolated')
    expect((await expired(moved)).result).toMatchObject({ details: { changed: false } })
    // Waiting for a payment table, nothing moved yet: released.
    const waiting = await payment('queued')
    expect((await expired(waiting)).result).toMatchObject({
      details: { changed: true, state: 'released' },
    })
  })

  it("asks an unknown close's question afresh after an answered one, never twice beside an open one", async () => {
    const closeUnknown = (id: string) =>
      applyService(
        world.app,
        {
          type: 'payment.closed',
          paymentId: id,
          outcome: 'unknown',
          code: null,
          receiptNumber: null,
          fiscalMemoryNumber: null,
        },
        worker(),
      )
    const earlier = async (id: string, done: boolean) =>
      world.owner.query(
        `insert into restro.alerts
           (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
            done_at, source, actor, job_id)
         values ($1, $2, $3, current_date, 'payment_unconfirmed', 'venue', $4, 'money.follow_up',
            '{}'::jsonb, $5, 'restro', 'system', 'test-seed')`,
        [newId('al'), world.tenantId, world.venueId, id, done ? new Date() : null],
      )
    const questions = async (id: string) =>
      (
        await world.owner.query<{ open: boolean }>(
          `select done_at is null as open from restro.alerts
            where subject_id = $1 and kind = 'payment_unconfirmed' order by open`,
          [id],
        )
      ).rows.map((row) => row.open)
    // An earlier question answered (a pay-first sent order's entry, #113): a fresh one is asked.
    const answered = await payment('checked')
    await earlier(answered, true)
    expect((await closeUnknown(answered)).result).toMatchObject({
      details: { changed: true, state: 'unconfirmed' },
    })
    expect(await questions(answered)).toEqual([false, true])
    // One still open: it stays the only one.
    const open = await payment('checked')
    await earlier(open, false)
    expect((await closeUnknown(open)).result).toMatchObject({ details: { changed: true } })
    expect(await questions(open)).toEqual([true])
  })

  it("tells Restro's team once about a payment stuck in the worker's own states", async () => {
    const stuck = (id: string) =>
      applyService(world.app, { type: 'payment.stuck', paymentId: id }, worker())
    const id = await payment('priced')
    expect((await stuck(id)).result).toMatchObject({
      status: 'accepted',
      details: { changed: true, state: 'priced' },
    })
    expect((await stuck(id)).result).toMatchObject({ details: { changed: false } })
    const raised = await world.owner.query<{ audience: string; permission: string | null }>(
      `select audience, permission from restro.alerts where subject_id = $1 and kind = $2`,
      [id, PAYMENT_STUCK_KIND],
    )
    expect(raised.rows).toEqual([{ audience: 'restro', permission: null }])
    // A payment waiting for the guest or a table is not the worker's to move on.
    for (const state of ['awaiting_guest', 'held']) {
      expect((await stuck(await payment(state))).result).toMatchObject({
        details: { changed: false },
      })
    }
  })

  // The check could not read the card form (#1294): the command judges that alone, by the database's
  // clock, so a payment that moved on meanwhile is never told of on the check's word.
  it("tells Restro's team of a card form over for the stuck bound that cannot be read", async () => {
    const unread = async (id: string) =>
      (
        await applyService(
          world.app,
          { type: 'payment.stuck', paymentId: id, unreadForm: true },
          worker(),
        )
      ).result
    const overFor = (id: string, ms: number | null) =>
      world.owner.query(
        `update restro.payments
            set session_ends_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
          where id = $1`,
        [id, ms],
      )
    const nothing = { status: 'accepted', details: { changed: false } }

    const id = await payment('awaiting_guest')
    expect(await unread(id)).toMatchObject(nothing)
    await overFor(id, PAYMENT_STUCK_MS - 9_000)
    expect(await unread(id)).toMatchObject(nothing)
    await overFor(id, PAYMENT_STUCK_MS)
    // The recovery's own call leaves the card form to the check.
    expect(
      (await applyService(world.app, { type: 'payment.stuck', paymentId: id }, worker())).result,
    ).toMatchObject(nothing)
    expect(await unread(id)).toMatchObject({
      status: 'accepted',
      details: { changed: true, state: 'awaiting_guest' },
    })
    await world.owner.query('update restro.alerts set done_at = now() where subject_id = $1', [id])
    expect(await unread(id)).toMatchObject(nothing)

    for (const state of ['priced', 'cancelling', 'held']) {
      const moved = await payment(state)
      await overFor(moved, PAYMENT_STUCK_MS)
      expect(await unread(moved), state).toMatchObject(nothing)
    }
    // A group payment ends with its gathering, not with one card form.
    const group = await payment('awaiting_guest')
    await world.owner.query('update restro.payments set shared_minor = 1450 where id = $1', [group])
    await overFor(group, PAYMENT_STUCK_MS)
    expect(await unread(group)).toMatchObject(nothing)
  })

  it('pauses paying in the app at the venue and lifts it, with its alert; ordering is not paused', async () => {
    const breaker = (action: 'pause' | 'progress' | 'lift') =>
      applyService(
        world.app,
        { type: 'paying.breaker', action, cause: null, breaker: { ...closedBreaker() } },
        worker(),
      )
    expect((await breaker('pause')).result).toMatchObject({
      status: 'refused',
      code: 'paying_not_offered',
    })
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', 'acct_route', 'connected', now(), 'restro', 'system', 'test-seed')
       on conflict do nothing`,
      [world.tenantId, world.venueId],
    )
    const state = async () =>
      (
        await world.owner.query<{ paused: boolean; alerts: string; pauses: string }>(
          `select (select paying_paused_at is not null from restro.payment_accounts
                    where venue_id = $1) as paused,
                  (select count(*) from restro.alerts where kind = $2 and subject_id = $1
                    and done_at is null)::text as alerts,
                  (select count(*) from restro.pauses where venue_id = $1)::text as pauses`,
          [world.venueId, PAYING_PAUSED_KIND],
        )
      ).rows[0]
    const pausesBefore = (await state())?.pauses
    expect((await breaker('pause')).result).toMatchObject({
      status: 'accepted',
      details: { paused: true, changed: true },
    })
    expect((await breaker('pause')).result).toMatchObject({ details: { changed: false } })
    expect((await breaker('progress')).result).toMatchObject({ details: { paused: true } })
    expect(await state()).toEqual({ paused: true, alerts: '1', pauses: pausesBefore })
    expect((await breaker('lift')).result).toMatchObject({
      details: { paused: false, changed: true },
    })
    expect(await state()).toEqual({ paused: false, alerts: '0', pauses: pausesBefore })
    const log = await world.owner.query<{ kind: string }>(
      `select kind from restro.log_entries where venue_id = $1 and reason = $2 order by seq`,
      [world.venueId, PAYING_PAUSED_KIND],
    )
    expect(log.rows.map((row) => row.kind)).toEqual(['alert.raised', 'alert.done'])
  })

  it('refuses an answer to a payment that is not unconfirmed', async () => {
    const { id } = await unconfirmed()
    await world.owner.query(
      `update restro.payments set state = 'captured', captured_minor = 1450 where id = $1`,
      [id],
    )
    expect((await answer(user(ownerId), id, 'no_receipt')).result).toMatchObject({
      status: 'refused',
      code: 'payment_not_unconfirmed',
    })
  })
})
