// A prepayment's receipt (#585, D175): a sale of its own with no table, one row of the venue's
// part-payment article with the amount, the card payment, closed with its receipt. Declared only
// where the switches allow it and the connector knows the article; with and without the
// electronic receipt; refused when the fiscal printer fails, unknown when the POS never answers.

import { IssuePrepaymentReceiptRequestSchema, type ServiceConnector } from '@restro/core'
import { capabilitiesCheck, kitContext } from '@restro/core/connectors/testing'
import { describe, expect, it } from 'vitest'

import { ManualClock } from './engine/clock'
import { SimEngine } from './engine/engine'
import { DEFAULT_SCENARIO, type SimScenario } from './engine/scenario'
import { type SimSwitches, switchesOf } from './switches'
import { inProcessTransport, simPosHarness } from './testing'

const GUEST = 'guest@example.test'
const AMOUNT = 5000
const PART_PAYMENT = '1098'

/** The default scenario with the venue's part-payment department set up in the POS. */
const WITH_DEPARTMENT: SimScenario = {
  ...DEFAULT_SCENARIO,
  articles: [
    ...DEFAULT_SCENARIO.articles,
    { id: PART_PAYMENT, name: 'ЧАСТИЧНИ ПЛАЩАНИЯ', priceMinor: 0, tip: false, partPayment: true },
  ],
}

const ON: Partial<SimSwitches> = { prepaymentSale: true, receiptNumberOnClose: true }

function setUp(changes: Partial<SimSwitches>, scenario: SimScenario = WITH_DEPARTMENT) {
  const clock = new ManualClock()
  const engine = new SimEngine({ switches: switchesOf('pilot', changes), clock, scenario })
  const harness = simPosHarness({
    name: 'prepayment',
    engine,
    clock,
    transport: inProcessTransport(engine),
  })
  return { harness, engine, connector: harness.connector, ctx: kitContext(harness) }
}

function issue(connector: ServiceConnector) {
  const method = connector.issuePrepaymentReceipt
  if (method === undefined) throw new Error('issuePrepaymentReceipt is not offered')
  return method.bind(connector)
}

function request(receiptEmail?: string) {
  return IssuePrepaymentReceiptRequestSchema.parse({
    amountMinor: AMOUNT,
    paymentType: null,
    ...(receiptEmail === undefined ? {} : { receiptEmail }),
    ref: 'prepay-receipt',
  })
}

describe("a prepayment's receipt on the simulated POS (D175, #585)", () => {
  it('is declared only with the sale, the receipt number and the part-payment article', async () => {
    const cases: [Partial<SimSwitches>, SimScenario, boolean][] = [
      [ON, WITH_DEPARTMENT, true],
      [{}, WITH_DEPARTMENT, false],
      [{ prepaymentSale: true }, WITH_DEPARTMENT, false],
      [ON, DEFAULT_SCENARIO, false],
    ]
    for (const [changes, scenario, declared] of cases) {
      const { harness, connector } = setUp(changes, scenario)
      expect(connector.capabilities.prepaymentReceipt).toBe(declared)
      expect(await capabilitiesCheck(harness)).toEqual([])
    }
  })

  it('without an email: one bill on no table, one part-payment row, the card payment, closed with its number', async () => {
    const { engine, connector, ctx } = setUp(ON)
    const tickets = engine.state.tickets.length
    const outcome = await issue(connector)(ctx, request())
    if (outcome.kind !== 'done') throw new Error(`the sale came back ${outcome.kind}`)
    expect(outcome.result.receiptNumber).toMatch(/^\d+$/)
    expect(outcome.result.electronicReceipt).toBeUndefined()
    const sold = engine.state.bills.filter((bill) => bill.table === '')
    expect(sold).toHaveLength(1)
    const [bill] = sold
    expect(bill).toMatchObject({
      state: 'closed',
      receipt: { number: outcome.result.receiptNumber },
    })
    expect(bill?.rows.map((row) => [row.article, row.amountMinor])).toEqual([
      [PART_PAYMENT, AMOUNT],
    ])
    const card = engine.state.paymentTypes.find((type) => type.kind === 'card')
    expect(bill?.payments.map((p) => [p.type, p.amountMinor])).toEqual([[card?.id, AMOUNT]])
    // No ticket prints at any bar.
    expect(engine.state.tickets).toHaveLength(tickets)
  })

  it('the POS sends the electronic receipt itself', async () => {
    const { engine, connector, ctx } = setUp({ ...ON, electronicReceipt: true })
    const outcome = await issue(connector)(ctx, request(GUEST))
    if (outcome.kind !== 'done') throw new Error(`the sale came back ${outcome.kind}`)
    expect(outcome.result.electronicReceipt).toBe('sent')
    expect(outcome.result.receiptFile).toBeUndefined()
    const bill = engine.state.bills.find((b) => b.table === '')
    expect(bill?.receipt).toMatchObject({ email: GUEST, delivery: 'sent' })
  })

  it('the POS returns the file, as it made it, for Restro to send', async () => {
    const { connector, ctx } = setUp({
      ...ON,
      electronicReceipt: true,
      electronicReceiptFile: true,
    })
    const outcome = await issue(connector)(ctx, request(GUEST))
    if (outcome.kind !== 'done') throw new Error(`the sale came back ${outcome.kind}`)
    expect(outcome.result.electronicReceipt).toBe('file')
    expect(outcome.result.receiptFile).toMatchObject({
      filename: `receipt-${outcome.result.receiptNumber}.pdf`,
      contentType: 'application/pdf',
    })
  })

  it('an email where the POS issues no electronic receipt is refused before any write', async () => {
    const { engine, connector, ctx } = setUp(ON)
    const outcome = await issue(connector)(ctx, request(GUEST))
    expect(outcome).toMatchObject({ kind: 'refused', refusal: { code: 'not_supported' } })
    expect(engine.calls().filter((call) => call.write)).toEqual([])
  })

  it('the fiscal printer fails: refused, and nothing is left on the POS', async () => {
    const { engine, connector, ctx } = setUp({ ...ON, closeSucceedsWithoutPrinter: false })
    engine.state.printerDown = true
    const outcome = await issue(connector)(ctx, request())
    expect(outcome).toMatchObject({ kind: 'refused', refusal: { code: 'fiscal_device' } })
    expect(engine.state.bills.filter((bill) => bill.table === '')).toEqual([])
  })

  it('the printer fails and the POS closes anyway: done, with no receipt number', async () => {
    const { engine, connector, ctx } = setUp(ON)
    engine.state.printerDown = true
    const outcome = await issue(connector)(ctx, request())
    expect(outcome).toMatchObject({ kind: 'done', result: { receiptNumber: null } })
  })

  it('the POS never answers: unknown', async () => {
    const { engine, connector, ctx } = setUp(ON)
    engine.faults.add({ on: 'sale', times: 1, fault: { kind: 'hang' } })
    const outcome = await issue(connector)(ctx, request())
    expect(outcome.kind).toBe('unknown')
  })

  it('the part-payment article is never sold on a table, and nothing else with no table', () => {
    const { engine } = setUp({ ...ON, oneCallSale: true })
    const login = engine.apiLogins()[0]
    if (login === undefined) throw new Error('no API login')
    const credentials = { user: login.id, password: login.password }
    const table = engine.state.tables.find((t) => !t.payment)?.id ?? 'none'
    const card = { type: null, amountMinor: AMOUNT, ref: null }
    const row = (article: string, amountMinor: number | null) => ({
      article,
      quantity: '1',
      note: null,
      options: [],
      ref: null,
      amountMinor,
    })
    const onTable = engine.call(credentials, {
      method: 'sale',
      table,
      rows: [row(PART_PAYMENT, AMOUNT)],
      payments: [card],
      receiptEmail: null,
    })
    expect(onTable.answer).toMatchObject({ ok: false, status: 501 })
    const colaWithNoTable = engine.call(credentials, {
      method: 'sale',
      table: null,
      rows: [row('1001', null)],
      payments: [{ ...card, amountMinor: 450 }],
      receiptEmail: null,
    })
    expect(colaWithNoTable.answer).toMatchObject({ ok: false, status: 501 })
  })
})
