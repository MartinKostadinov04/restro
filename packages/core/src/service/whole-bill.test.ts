import { describe, expect, it } from 'vitest'
import {
  decideWholeBill,
  shownPaymentStep,
  type WholeBillFacts,
  type WholeBillReading,
  wholeBillNow,
} from './whole-bill'

const LINES = [
  { pos: '11', quantity: '2.000000', amountMinor: 1400 },
  { pos: '12', quantity: '1', amountMinor: 750 },
]

const BILL: WholeBillReading = {
  pos: '900',
  totalMinor: 2150,
  paidMinor: 0,
  paymentInFlight: false,
  lines: [
    { pos: '12', quantity: '1.0', amountMinor: 750 },
    { pos: '11', quantity: '2', amountMinor: 1400 },
  ],
}

const WHOLE: WholeBillFacts = {
  supported: true,
  onBill: true,
  severalCards: false,
  severalPayments: false,
  oneTable: true,
  bills: [BILL],
  lines: LINES,
  heldByOthers: false,
  orderOpen: false,
  orderUnconfirmed: false,
}

const why = (facts: Partial<WholeBillFacts>) => {
  const decision = decideWholeBill({ ...WHOLE, ...facts })
  return decision.own ? 'own' : decision.because
}
const withBill = (bill: Partial<WholeBillReading>) => why({ bills: [{ ...BILL, ...bill }] })

describe('which route a payment takes (D221)', () => {
  it('closes the guests’ own bill when the payment is the whole of it', () => {
    expect(decideWholeBill(WHOLE)).toEqual({ own: true, bill: '900' })
  })

  it('closes it there for several guests’ cards too, where the POS takes one payment per card', () => {
    expect(why({ severalCards: true, severalPayments: true })).toBe('own')
  })

  it.each<[string, Partial<WholeBillFacts>, string]>([
    ['the POS does not notice a changed bill', { supported: false }, 'not_supported'],
    ['the payment is for an order on no bill yet', { onBill: false }, 'not_on_bill'],
    ['the POS takes one payment per close', { severalCards: true }, 'several_cards'],
    ['a linked table is in it', { oneTable: false }, 'linked_tables'],
    ['the reading is not complete', { bills: null }, 'incomplete'],
    ['the table has no bill', { bills: [] }, 'no_bill'],
    ['a second bill is on the table', { bills: [BILL, { ...BILL, pos: '901' }] }, 'several_bills'],
    ['another payment holds an item', { heldByOthers: true }, 'other_payment'],
    ['an order is on its way', { orderOpen: true }, 'order_open'],
    ['an order is unconfirmed', { orderUnconfirmed: true }, 'order_open'],
  ])('takes a payment table when %s', (_, facts, because) => {
    expect(why(facts)).toBe(because)
  })

  it('takes a payment table when the bill is not exactly the payment', () => {
    const [second, first] = BILL.lines
    if (first === undefined || second === undefined) throw new Error('no lines')
    const more = { pos: '13', quantity: '1', amountMinor: 0 }
    // An item the payment does not pay, even one that costs nothing.
    expect(withBill({ lines: [...BILL.lines, more] })).toBe('not_whole')
    expect(withBill({ lines: [first], totalMinor: 1400 })).toBe('not_whole')
    // Another item for the same money.
    expect(withBill({ lines: [first, { ...second, pos: '13' }] })).toBe('not_whole')
    // A part of an item, and a changed price.
    expect(withBill({ lines: [second, { ...first, quantity: '3' }] })).toBe('not_whole')
    expect(withBill({ lines: [second, { ...first, amountMinor: 1500 }], totalMinor: 2250 })).toBe(
      'not_whole',
    )
    // A charge outside the lines, and money on the bill already.
    expect(withBill({ totalMinor: 2250 })).toBe('not_whole')
    expect(withBill({ paidMinor: 1 })).toBe('not_whole')
    expect(withBill({ paymentInFlight: true })).toBe('not_whole')
    expect(why({ lines: [] })).toBe('not_whole')
    expect(why({ lines: [{ ...LINES[0], pos: null }, LINES[1]] as WholeBillFacts['lines'] })).toBe(
      'not_whole',
    )
  })
})

describe('the word of a payment’s step', () => {
  it('is its state, except where the bill is closed on the guests’ own table', () => {
    for (const moved of [true, false]) {
      expect(shownPaymentStep('isolated', {}, moved)).toBe('isolated')
      expect(shownPaymentStep('isolated', { ownTable: true }, moved)).toBe('own_table')
      expect(shownPaymentStep('checked', {}, moved)).toBe('checked')
      expect(shownPaymentStep('checked', { leftOwnTable: true }, moved)).toBe('queued')
      expect(shownPaymentStep('isolated', { leftOwnTable: true }, moved)).toBe('queued')
      expect(shownPaymentStep('queued', { paymentTableId: 'tb_1' }, moved)).toBe('queued')
      expect(shownPaymentStep(null, {}, moved)).toBeNull()
    }
  })

  it('a payment table claimed after the money: moved there only if a move was sent (#1510)', () => {
    for (const state of ['checked', 'isolated']) {
      expect(shownPaymentStep(state, { paymentTableId: 'tb_1' }, true)).toBe('isolated')
      expect(shownPaymentStep(state, { paymentTableId: 'tb_1' }, false)).toBe('queued')
    }
  })
})

describe('whether the bill the payment took is still the same', () => {
  it('finds it by its own id, whatever else is on the table', () => {
    const other = { ...BILL, pos: '901', lines: [], totalMinor: 0 }
    expect(wholeBillNow([other, BILL], '900', LINES)).toBe('same')
    expect(wholeBillNow([other], '900', LINES)).toBe('gone')
    expect(wholeBillNow([], '900', LINES)).toBe('gone')
    // The same items on another bill are another bill.
    expect(wholeBillNow([{ ...BILL, pos: '901' }], '900', LINES)).toBe('gone')
  })

  it('sees an item added, removed or swapped at the same total, and money paid on it', () => {
    const [second, first] = BILL.lines
    if (first === undefined || second === undefined) throw new Error('no lines')
    const now = (bill: Partial<WholeBillReading>) =>
      wholeBillNow([{ ...BILL, ...bill }], '900', LINES)
    expect(now({ lines: [...BILL.lines, { pos: '13', quantity: '1', amountMinor: 0 }] })).toBe(
      'changed',
    )
    expect(now({ lines: [first], totalMinor: 1400 })).toBe('changed')
    expect(now({ lines: [first, { ...second, pos: '13' }] })).toBe('changed')
    expect(now({ paidMinor: 500 })).toBe('changed')
  })
})
