// A booking's prepayment taken off the bill on close (#682, D181): declared only where the switches
// allow it and the connector knows the venue's part-payment article; the close carries the advance,
// the POS puts one row of the part-payment article at minus the advance on the bill and takes the
// card payment for the rest, and the closed bill read back reports exactly that advance.
// Undeclared, a close with an advance is refused `not_supported` before any write.

import {
  addMinor,
  type IsolatedHandle,
  type PosRef,
  type ServiceConnector,
  type ServiceContext,
  subtractMinor,
} from '@restro/core'
import { advanceOnCloseCheck, capabilitiesCheck, kitContext } from '@restro/core/connectors/testing'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { ManualClock } from './engine/clock'
import { billTotal, SimEngine } from './engine/engine'
import { DEFAULT_SCENARIO, type SimScenario } from './engine/scenario'
import { quantityText } from './engine/units'
import { type SimSwitches, switchesOf } from './switches'
import { inProcessTransport, simPosHarness } from './testing'

const PART_PAYMENT = '1098'
const ARTICLES = ['1001', 'gin tonic', '1004']

/** The default scenario with the venue's part-payment department set up in the POS. */
const WITH_DEPARTMENT: SimScenario = {
  ...DEFAULT_SCENARIO,
  articles: [
    ...DEFAULT_SCENARIO.articles,
    { id: PART_PAYMENT, name: 'ЧАСТИЧНИ ПЛАЩАНИЯ', priceMinor: 0, tip: false, partPayment: true },
  ],
}

const ON: Partial<SimSwitches> = {
  prepaymentSale: true,
  receiptNumberOnClose: true,
  readClosedBills: true,
  prepaymentDiscountOnClose: true,
}

function setUp(changes: Partial<SimSwitches>, scenario: SimScenario = WITH_DEPARTMENT) {
  const clock = new ManualClock()
  const engine = new SimEngine({ switches: switchesOf('pilot', changes), clock, scenario })
  const harness = simPosHarness({
    name: 'advance',
    engine,
    clock,
    transport: inProcessTransport(engine),
  })
  return { harness, engine, connector: harness.connector, ctx: kitContext(harness) }
}

/** Moves every line of the table's one bill to a free payment table. */
async function isolateAll(
  connector: ServiceConnector,
  ctx: ServiceContext,
  table: PosRef,
  paymentTable: PosRef,
): Promise<IsolatedHandle> {
  const reading = await connector.readTable(ctx, table)
  if (!reading.complete) throw new Error(`incomplete: ${reading.reason}`)
  const bill = reading.value.bills[0]
  if (bill === undefined) throw new Error('no bill on the table')
  const isolated = await connector.isolateLines(ctx, {
    table,
    picks: bill.lines.map((line) => ({ bill: bill.ref, line: line.ref, quantity: line.quantity })),
    paymentTable,
    ref: 'advance-isolate',
  })
  if (isolated.kind !== 'done') throw new Error(`isolating came back ${isolated.kind}`)
  return isolated.result.isolated
}

describe("a booking's prepayment off the bill on the simulated POS (D181, #682)", () => {
  it('is declared only with its switch, the sale, closed bills read back and the department', async () => {
    const cases: [Partial<SimSwitches>, SimScenario, boolean][] = [
      [ON, WITH_DEPARTMENT, true],
      [{ ...ON, prepaymentDiscountOnClose: false }, WITH_DEPARTMENT, false],
      [{ ...ON, readClosedBills: false }, WITH_DEPARTMENT, false],
      [{ ...ON, receiptNumberOnClose: false }, WITH_DEPARTMENT, false],
      [{ ...ON, approvalAtBar: true }, WITH_DEPARTMENT, false],
      [ON, DEFAULT_SCENARIO, false],
    ]
    for (const [changes, scenario, declared] of cases) {
      const { harness, connector } = setUp(changes, scenario)
      expect(connector.capabilities.advanceDiscountOnClose).toBe(declared)
      expect(await capabilitiesCheck(harness)).toEqual([])
    }
    expect(() => switchesOf('pilot', { prepaymentDiscountOnClose: true })).toThrow(/prepaymentSale/)
  })

  it('passes the kit: one discount row of the advance, read back on the closed bill', async () => {
    const { harness } = setUp(ON)
    expect(await advanceOnCloseCheck(harness)).toEqual([])
  })

  it('undeclared, refuses a close with an advance not_supported before any write', async () => {
    const { harness, connector } = setUp({ ...ON, prepaymentDiscountOnClose: false })
    expect(connector.capabilities.advanceDiscountOnClose).toBe(false)
    expect(await advanceOnCloseCheck(harness)).toEqual([])
  })

  it('for any lines, advance and tip: the bill closes at lines − advance + tip, the card pays that', async () => {
    const { harness, engine, connector, ctx } = setUp({ ...ON, tipAsLine: true })
    const { waiter } = harness
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            article: fc.nat(ARTICLES.length - 1),
            thousandths: fc.integer({ min: 1000, max: 5000 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.nat({ max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        async (rows, seed, tipMinor) => {
          await harness.pos.reset()
          const table = await waiter.emptyTable()
          const paymentTable = await waiter.paymentTable()
          if (paymentTable === null) throw new Error('the pilot profile moves rows')
          const opened = engine.waiter.addRound(
            table.pos,
            rows.map((row) => ({
              article: ARTICLES[row.article] ?? '1001',
              quantity: quantityText(row.thousandths),
            })),
          )
          const linesMinor = engine.state.bills
            .filter((bill) => bill.id === opened.bill)
            .reduce((sum, bill) => addMinor(sum, billTotal(bill)), 0)
          const advanceMinor = 1 + (seed % linesMinor)

          const handle = await isolateAll(connector, ctx, table, paymentTable)
          const amountMinor = addMinor(subtractMinor(linesMinor, advanceMinor), tipMinor)
          const outcome = await connector.payAndClose(ctx, {
            isolated: handle,
            amountMinor,
            tipMinor,
            advanceMinor,
            paymentType: null,
            ref: 'advance-close',
          })
          expect(outcome.kind).toBe('done')
          const closed = await waiter.closedBill?.(handle.ref)
          expect(closed?.totalMinor).toBe(amountMinor)
          const discounts =
            closed?.lines.filter((line) => line.item?.pos === PART_PAYMENT) ?? []
          expect(discounts.map((line) => line.amountMinor)).toStrictEqual([-advanceMinor])
          const paid = engine.state.bills.find((bill) => bill.id === handle.ref.pos)?.payments
          expect(paid?.map((payment) => payment.amountMinor)).toStrictEqual([amountMinor])
          const read = await connector.readClosedBill?.(ctx, handle)
          expect(read).toMatchObject({ complete: true, value: { advanceMinor } })
        },
      ),
      { numRuns: 25 },
    )
  })

  it('refuses an advance above the bill, and the bill stays open and untouched', async () => {
    const { harness, engine, connector, ctx } = setUp(ON)
    const table = await harness.waiter.emptyTable()
    const paymentTable = await harness.waiter.paymentTable()
    if (paymentTable === null) throw new Error('the pilot profile moves rows')
    engine.waiter.addRound(table.pos, [{ article: '1001', quantity: '1' }])
    const handle = await isolateAll(connector, ctx, table, paymentTable)
    const bill = engine.state.bills.find((b) => b.id === handle.ref.pos)
    if (bill === undefined) throw new Error('no isolated bill')
    const linesMinor = billTotal(bill)
    const outcome = await connector.payAndClose(ctx, {
      isolated: handle,
      amountMinor: 0,
      tipMinor: 0,
      advanceMinor: addMinor(linesMinor, 1),
      paymentType: null,
      ref: 'advance-too-much',
    })
    expect(outcome).toMatchObject({ kind: 'refused', refusal: { code: 'amount_mismatch' } })
    const after = engine.state.bills.find((b) => b.id === handle.ref.pos)
    expect(after?.state).toBe('open')
    expect(after?.rows.some((row) => row.article === PART_PAYMENT)).toBe(false)
  })
})
