import { PAYMENT_STATES } from '@restro/db'
import { describe, expect, it } from 'vitest'
import {
  decideEmptiedBill,
  EMPTIED_BILL_BUSY,
  EMPTIED_BILL_TRIES,
  type EmptiedBillFacts,
  emptiedBillCloses,
  holdsVisit,
  type PaymentStanding,
  paymentStanding,
} from './emptied-bill'

const FACTS: EmptiedBillFacts = {
  complete: true,
  lines: 0,
  takenBy: ['paid'],
  orderOpen: false,
  orderUnconfirmed: false,
  asked: false,
  slotFree: true,
  closes: 'by_call',
  tries: 0,
  busy: 0,
}

describe('what becomes of a bill whose items were paid from the phones (#1465)', () => {
  const rows: readonly [string, Partial<EmptiedBillFacts>, ReturnType<typeof decideEmptiedBill>][] =
    [
      ['empty, paid, nothing in the way', {}, { do: 'close' }],
      ['two payments, both paid', { takenBy: ['paid', 'paid'] }, { do: 'close' }],
      ['one paid, one undone and back', { takenBy: ['paid', 'returned'] }, { do: 'close' }],
      ['the reading is incomplete', { complete: false }, { do: 'nothing', because: 'incomplete' }],
      ['a line is on it', { lines: 1 }, { do: 'nothing', because: 'has_lines' }],
      ['no payment touched it', { takenBy: [] }, { do: 'nothing', because: 'no_payment' }],
      [
        'every payment was undone',
        { takenBy: ['returned'] },
        { do: 'nothing', because: 'not_paid' },
      ],
      [
        'a payment has its items elsewhere',
        { takenBy: ['paid', 'open'] },
        { do: 'wait', because: 'payment_open' },
      ],
      [
        'the only payment is still on its way',
        { takenBy: ['open'] },
        { do: 'wait', because: 'payment_open' },
      ],
      [
        'a payment has not moved anything yet',
        { takenBy: ['paid', 'starting'] },
        { do: 'wait', because: 'payment_open' },
      ],
      [
        'items neither paid nor back',
        { takenBy: ['paid', 'stranded'] },
        { do: 'nothing', because: 'lines_not_back' },
      ],
      ['an order is open', { orderOpen: true }, { do: 'wait', because: 'order_open' }],
      ['the table is being written to', { slotFree: false }, { do: 'wait', because: 'table_busy' }],
      ['staff were asked', { asked: true }, { do: 'nothing', because: 'staff_asked' }],
      ['the POS offers neither', { closes: 'staff' }, { do: 'staff' }],
      [
        'the POS offers neither and an order is open',
        { closes: 'staff', orderOpen: true },
        { do: 'wait', because: 'order_open' },
      ],
      [
        'an order is unconfirmed',
        { orderUnconfirmed: true },
        { do: 'wait', because: 'order_open' },
      ],
      [
        'an order is unconfirmed and the POS closes the bill by itself',
        { orderUnconfirmed: true, closes: 'itself' },
        { do: 'wait', because: 'order_open' },
      ],
      [
        'an order is unconfirmed and the tries are used up',
        { orderUnconfirmed: true, tries: EMPTIED_BILL_TRIES },
        { do: 'wait', because: 'order_open' },
      ],
      [
        'the POS offers neither and an order is unconfirmed',
        { closes: 'staff', orderUnconfirmed: true },
        { do: 'staff' },
      ],
      [
        'the POS offers neither, one order is unconfirmed and another is open',
        { closes: 'staff', orderUnconfirmed: true, orderOpen: true },
        { do: 'wait', because: 'order_open' },
      ],
      [
        'the POS offers neither, an order is unconfirmed and a payment is not over',
        { closes: 'staff', orderUnconfirmed: true, takenBy: ['paid', 'starting'] },
        { do: 'wait', because: 'payment_open' },
      ],
      ['the last try but one', { tries: EMPTIED_BILL_TRIES - 1 }, { do: 'close' }],
      ['the tries are used up', { tries: EMPTIED_BILL_TRIES }, { do: 'staff' }],
      ['the POS was busy every time but one', { busy: EMPTIED_BILL_BUSY - 1 }, { do: 'close' }],
      ['the POS is busy for ever', { busy: EMPTIED_BILL_BUSY }, { do: 'staff' }],
      [
        'the POS closes it by itself',
        { closes: 'itself' },
        { do: 'wait', because: 'closes_itself' },
      ],
      [
        'the POS should have closed it and did not',
        { closes: 'itself', tries: EMPTIED_BILL_TRIES },
        { do: 'staff' },
      ],
    ]
  it.each(rows)('%s', (_name, change, expected) => {
    expect(decideEmptiedBill({ ...FACTS, ...change })).toEqual(expected)
  })

  it('keeps the visit open only while Restro still has something to do or to wait for', () => {
    expect(holdsVisit({ do: 'close' })).toBe(true)
    expect(holdsVisit({ do: 'wait', because: 'order_open' })).toBe(true)
    expect(holdsVisit({ do: 'staff' })).toBe(false)
    expect(holdsVisit({ do: 'nothing', because: 'no_payment' })).toBe(false)
  })

  it('reads the connector facts, and a connector that declares neither leaves it to staff', () => {
    expect(emptiedBillCloses({})).toBe('staff')
    expect(emptiedBillCloses({ closeEmptyBill: false, emptiedBillClosesItself: false })).toBe(
      'staff',
    )
    expect(emptiedBillCloses({ closeEmptyBill: true })).toBe('by_call')
    expect(emptiedBillCloses({ emptiedBillClosesItself: true })).toBe('itself')
  })
})

describe('where a payment stands for the bill it took items from', () => {
  const back = new Date()
  /** Every state, without money, without its items seen back, with a payment table. */
  const bare: Record<(typeof PAYMENT_STATES)[number], PaymentStanding> = {
    requested: 'starting',
    priced: 'starting',
    awaiting_guest: 'starting',
    held: 'starting',
    queued: 'starting',
    isolated: 'open',
    entered: 'open',
    checked: 'open',
    closed: 'open',
    cancelling: 'open',
    captured: 'paid',
    released: 'returned',
    unconfirmed: 'open',
    stranded: 'stranded',
    capture_failed: 'stranded',
    not_charged: 'stranded',
    outcome_unknown: 'stranded',
  }
  it.each(PAYMENT_STATES.map((state) => [state] as const))('%s', (state) => {
    const payment = { state, capturedMinor: null, linesBackAt: null, paymentTableId: 'tb' }
    expect(paymentStanding(payment)).toBe(bare[state])
  })

  it('a final payment whose items were seen back is returned, and one with money is paid', () => {
    const over = { capturedMinor: null, linesBackAt: back, paymentTableId: null }
    expect(paymentStanding({ ...over, state: 'unconfirmed' })).toBe('returned')
    expect(paymentStanding({ ...over, state: 'stranded' })).toBe('returned')
    expect(paymentStanding({ ...over, state: 'stranded', capturedMinor: 100 })).toBe('paid')
    expect(paymentStanding({ ...over, state: 'unconfirmed', linesBackAt: null })).toBe('stranded')
  })
})
