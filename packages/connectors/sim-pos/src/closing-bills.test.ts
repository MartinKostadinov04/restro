// Closing an emptied bill, and a close that says what the bill held when it was read (D221,
// #1465): the simulated POS's own rules, call by call, and the connector over them. The contract
// itself is held by the conformance kit (`conformance.test.ts`); here are the cases the kit cannot
// set up on every POS (a locked bill, a bill's own charge, rows waiting at the bar, a row whose
// amount or the bill's total alone changed), the switches,
// and that a close without the bill as read is what it always was.

import { posRef } from '@restro/core'
import { kitContext } from '@restro/core/connectors/testing'
import { describe, expect, it } from 'vitest'

import type { SimCall } from './engine/calls'
import { ManualClock } from './engine/clock'
import { type Credentials, SimEngine } from './engine/engine'
import type { SimBill } from './engine/state'
import { type SimSwitches, switchesOf } from './switches'
import { inProcessTransport, simPosHarness } from './testing'

const TABLE = 'T 8 hall'
const EMPTIES = { emptiedBill: 'staysOpen', closeEmptyBill: true } as const

function sim(changes: Partial<SimSwitches> = {}) {
  const clock = new ManualClock()
  const engine = new SimEngine({ switches: switchesOf('pilot', changes), clock })
  const login = engine.apiLogins()[0]
  const bill = engine.state.bills.find((b) => b.table === TABLE && b.state === 'open')
  const payment = engine.state.tables.find((table) => table.payment)
  if (login === undefined || bill === undefined || payment === undefined) {
    throw new Error('the default scenario has a login, a bill on Table 8 and a payment table')
  }
  const user: Credentials = { user: login.id, password: login.password }
  const call = (what: SimCall) => {
    clock.advance(1000)
    return engine.call(user, what).answer
  }
  const empty = () =>
    call({
      method: 'moveRows',
      bill: bill.id,
      rows: bill.rows.map((row) => ({ row: row.id, quantity: null })),
      to: { table: payment.id, bill: null },
    })
  return { clock, engine, login, bill, payment, call, empty }
}

const closeEmpty = (bill: SimBill, table = bill.table): SimCall => ({
  method: 'closeEmptyBill',
  bill: bill.id,
  table,
})

const total = (bill: SimBill) =>
  bill.rows.reduce((sum, row) => sum + row.amountMinor, bill.chargeMinor)

const asRead = (bill: SimBill) => ({
  total: total(bill),
  paid: 0,
  rows: bill.rows.map((row) => ({
    id: row.id,
    quantity: String(row.quantity / 1000),
    amount: row.amountMinor,
  })),
})

const close = (bill: SimBill, read: ReturnType<typeof asRead> | null = null): SimCall => ({
  method: 'closeBill',
  bill: bill.id,
  payments: [{ type: null, amountMinor: total(bill) }],
  note: null,
  receiptEmail: null,
  ...(read === null ? {} : { asRead: read }),
})

describe('the simulated POS closes an emptied bill', () => {
  it('closes it with no payment, no receipt and no ticket', () => {
    const { engine, bill, call, empty } = sim(EMPTIES)
    expect(empty()).toMatchObject({ ok: true })
    expect(bill.state).toBe('open')
    const tickets = engine.state.tickets.length
    expect(call(closeEmpty(bill))).toMatchObject({ ok: true })
    expect(bill).toMatchObject({ state: 'closed', payments: [], receipt: null })
    expect(bill.closedAt).not.toBeNull()
    expect(engine.state.tickets).toHaveLength(tickets)
  })

  it('answers a closed bill as done and leaves it as it was', () => {
    const { engine, bill, call } = sim(EMPTIES)
    engine.waiter.closeBill(bill.id)
    const before = structuredClone(bill)
    expect(call(closeEmpty(bill))).toMatchObject({ ok: true })
    expect(bill).toEqual(before)
  })

  it('refuses a bill with rows, with a charge of its own, or with a row waiting at the bar', () => {
    const rows = sim(EMPTIES)
    expect(rows.call(closeEmpty(rows.bill))).toMatchObject({ ok: false, code: 'bill_not_empty' })
    expect(rows.bill.state).toBe('open')

    const charged = sim(EMPTIES)
    charged.empty()
    charged.engine.waiter.chargeBill(charged.bill.id, 300)
    expect(charged.call(closeEmpty(charged.bill))).toMatchObject({ code: 'bill_not_empty' })
    expect(charged.bill.state).toBe('open')

    const waiting = sim({ ...EMPTIES, approvalAtBar: true })
    waiting.empty()
    const article = waiting.engine.state.articles[0]?.id ?? ''
    waiting.call({
      method: 'addRows',
      table: waiting.bill.table,
      bill: waiting.bill.id,
      rows: [{ article, quantity: '1', note: null, options: [], ref: null, amountMinor: null }],
      ref: null,
    })
    expect(waiting.bill.rows.map((row) => row.pending)).toEqual([true])
    expect(waiting.call(closeEmpty(waiting.bill))).toMatchObject({ code: 'bill_not_empty' })
    expect(waiting.bill.state).toBe('open')
  })

  it('refuses a bill with a payment on it, whatever its rows say', () => {
    const { bill, call, empty } = sim(EMPTIES)
    empty()
    // The simulator takes payments only as it closes a bill, so the open bill is given one here.
    bill.payments = [{ type: 'cash', amountMinor: 100, ref: null, by: 'w1', at: '' }]
    expect(call(closeEmpty(bill))).toMatchObject({ ok: false, code: 'bill_not_empty' })
    expect(bill.state).toBe('open')
  })

  it('refuses a bill on another table than the one named, and one held on a terminal', () => {
    const { engine, bill, payment, call, empty } = sim(EMPTIES)
    empty()
    expect(call(closeEmpty(bill, payment.id))).toMatchObject({ ok: false, code: 'bill_changed' })
    engine.waiter.lockBill(bill.id)
    expect(call(closeEmpty(bill))).toMatchObject({ ok: false, code: 'bill_locked' })
    expect(bill.state).toBe('open')
  })

  it('is undefined where the switch is off', () => {
    const { bill, call, empty } = sim({ emptiedBill: 'staysOpen' })
    empty()
    expect(call(closeEmpty(bill))).toMatchObject({ status: 501, code: 'undefined_behaviour' })
    expect(bill.state).toBe('open')
  })
})

describe('the simulated POS refuses to close a bill that changed since it was read', () => {
  const CHECKS = { closeRefusesChangedBill: true }

  it('closes the bill as it was read', () => {
    const { bill, call } = sim(CHECKS)
    expect(call(close(bill, asRead(bill)))).toMatchObject({ ok: true })
    expect(bill.state).toBe('closed')
  })

  it.each([
    ['a row more', (read: ReturnType<typeof asRead>) => ({ ...read, rows: read.rows.slice(1) })],
    [
      'another row in its place',
      (read: ReturnType<typeof asRead>) => ({
        ...read,
        rows: read.rows.map((row, at) => (at === 0 ? { ...row, id: 'row-gone' } : row)),
      }),
    ],
    [
      'another quantity',
      (read: ReturnType<typeof asRead>) => ({
        ...read,
        rows: read.rows.map((row, at) => (at === 0 ? { ...row, quantity: '7' } : row)),
      }),
    ],
    [
      'another amount on a row',
      (read: ReturnType<typeof asRead>) => ({
        ...read,
        rows: read.rows.map((row, at) => (at === 0 ? { ...row, amount: row.amount + 1 } : row)),
      }),
    ],
    ['another total', (read: ReturnType<typeof asRead>) => ({ ...read, total: read.total + 1 })],
    ['another amount paid', (read: ReturnType<typeof asRead>) => ({ ...read, paid: 1 })],
  ])('refuses %s, with nothing closed or recorded', (_what, was) => {
    const { bill, call } = sim(CHECKS)
    const before = structuredClone(bill)
    expect(call(close(bill, was(asRead(bill))))).toMatchObject({ ok: false, code: 'bill_changed' })
    expect(bill).toEqual(before)
  })

  it('reads the rows in any order: only what the bill holds counts', () => {
    const { engine, bill, call } = sim(CHECKS)
    const article = engine.state.articles[0]?.id ?? ''
    engine.waiter.addRound(bill.table, [{ article }])
    const read = asRead(bill)
    expect(read.rows.length).toBeGreaterThan(1)
    const answer = call(close(bill, { ...read, rows: read.rows.toReversed() }))
    expect(answer).toMatchObject({ ok: true })
  })

  it('a wrong payment on a bill that did not change is still amount_mismatch', () => {
    const { bill, call } = sim(CHECKS)
    const payments = [{ type: null, amountMinor: total(bill) + 1 }]
    const wrong = { ...close(bill, asRead(bill)), payments } as SimCall
    expect(call(wrong)).toMatchObject({ ok: false, code: 'amount_mismatch' })
    expect(bill.state).toBe('open')
  })

  it('is undefined where the switch is off, and a close without it is what it was', () => {
    const { bill, call } = sim()
    expect(call(close(bill, asRead(bill)))).toMatchObject({ code: 'undefined_behaviour' })
    expect(bill.state).toBe('open')
    expect(call(close(bill))).toMatchObject({ ok: true })
  })

  it('takes a tip in the close only with the bill as it was read', () => {
    const { bill, engine, call } = sim({ closeRefusesChangedBill: true, tipAsLine: true })
    const article = engine.state.articles.find((a) => a.tip)?.id ?? ''
    const tip = { article, amountMinor: 100, ref: null }
    const payments = [{ type: null, amountMinor: total(bill) + 100 }]
    const withTip = { ...close(bill), payments, tip } as SimCall
    const rows = bill.rows.length
    expect(call(withTip)).toMatchObject({ code: 'undefined_behaviour' })
    const after = engine.state.bills.find((b) => b.id === bill.id)
    expect(after).toMatchObject({ state: 'open', payments: [] })
    expect(after?.rows).toHaveLength(rows)
  })
})

describe('the switches of both facts', () => {
  const declared = (changes: Partial<SimSwitches>) => {
    const clock = new ManualClock()
    const engine = new SimEngine({ switches: switchesOf('pilot', changes), clock })
    const transport = inProcessTransport(engine)
    return simPosHarness({ name: 'switches', engine, clock, transport }).connector
  }

  it('declares nothing by default, whatever an emptied bill does', () => {
    for (const emptiedBill of ['closes', 'staysOpen'] as const) {
      const connector = declared({ emptiedBill })
      expect(connector.capabilities).toMatchObject({
        emptiedBillClosesItself: false,
        closeEmptyBill: false,
        closeRefusesChangedBill: false,
      })
      expect(connector.closeEmptyBill).toBeUndefined()
    }
  })

  it('declares each fact by its own switch', () => {
    expect(declared({ saysEmptiedBillCloses: true }).capabilities.emptiedBillClosesItself).toBe(
      true,
    )
    expect(declared(EMPTIES).capabilities.closeEmptyBill).toBe(true)
    expect(declared(EMPTIES).closeEmptyBill).toBeTypeOf('function')
    expect(declared({ closeRefusesChangedBill: true }).capabilities.closeRefusesChangedBill).toBe(
      true,
    )
  })

  it('refuses the switches that contradict each other', () => {
    expect(() =>
      switchesOf('pilot', { saysEmptiedBillCloses: true, emptiedBill: 'staysOpen' }),
    ).toThrow('saysEmptiedBillCloses')
    expect(() => switchesOf('pilot', { closeEmptyBill: true })).toThrow('closeEmptyBill')
    expect(() => switchesOf('cautious', { closeRefusesChangedBill: true })).toThrow(
      'closeRefusesChangedBill',
    )
  })
})

describe('the connector over them', () => {
  it('reports a locked bill, and a bill the POS does not know, without closing anything', async () => {
    const clock = new ManualClock()
    const engine = new SimEngine({ switches: switchesOf('pilot', EMPTIES), clock })
    const transport = inProcessTransport(engine)
    const harness = simPosHarness({ name: 'empties', engine, clock, transport })
    const table = await harness.waiter.emptyTable()
    const opened = await harness.waiter.openBill(table, {
      openedAt: clock.now(),
      byRestro: true,
    })
    const bill = engine.state.bills.find((b) => b.id === opened.pos)
    if (bill === undefined) throw new Error('the bill was opened')
    engine.waiter.moveLines(
      bill.id,
      bill.rows.map((row) => ({ row: row.id })),
      (await harness.waiter.paymentTable())?.pos ?? '',
    )
    engine.waiter.lockBill(bill.id)
    const ctx = kitContext(harness)
    expect(
      await harness.connector.closeEmptyBill?.(ctx, { bill: opened, table, ref: 'locked' }),
    ).toMatchObject({ kind: 'refused', refusal: { code: 'bill_locked', scope: 'bill' } })
    expect(
      await harness.connector.closeEmptyBill?.(ctx, { bill: posRef('no-bill'), table, ref: 'x' }),
    ).toMatchObject({ kind: 'refused', refusal: { code: 'bill_changed', scope: 'bill' } })
    expect(bill.state).toBe('open')
  })
})
