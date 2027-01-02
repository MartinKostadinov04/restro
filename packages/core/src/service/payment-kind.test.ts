// The two shapes of a payment row (#582; D136 12.1): a property over every row the guards can meet.
// A prepayment never comes back attached to a table or a sitting, a table's payment never comes back
// without them, and a row that breaks either shape is never read as the other: it throws.
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { prepaymentOf, tablePaymentOf } from './payment-kind'
import { prepaymentCaptureMinor, prepaymentNextStep } from './reservations/prepayment'

const id = (prefix: string) => fc.stringMatching(/^[0-9A-Za-z]{4,12}$/).map((s) => `${prefix}_${s}`)
const row = fc.record({
  kind: fc.constantFrom('on_bill', 'pay_first', 'prepayment'),
  tableId: fc.option(id('tb'), { nil: null }),
  sittingId: fc.option(id('st'), { nil: null }),
  reservationId: fc.option(id('rv'), { nil: null }),
})

/** What a guard gives back, or that it refused the row. */
function attempt<T>(read: () => T): T | 'throws' {
  try {
    return read()
  } catch {
    return 'throws'
  }
}

describe('the shape of a payment row (#582)', () => {
  it('never gives a prepayment with a table or a sitting, and never a table payment without them', () => {
    fc.assert(
      fc.property(row, (payment) => {
        const prepayment = attempt(() => prepaymentOf(payment))
        const table = attempt(() => tablePaymentOf(payment))
        if (prepayment !== null && prepayment !== 'throws') {
          expect(prepayment.tableId).toBeNull()
          expect(prepayment.sittingId).toBeNull()
          expect(prepayment.reservationId).not.toBeNull()
          // A prepayment is never read as a table's payment.
          expect(table).toBeNull()
        }
        if (table !== null && table !== 'throws') {
          expect(table.kind).not.toBe('prepayment')
          expect(table.tableId).not.toBeNull()
          expect(table.sittingId).not.toBeNull()
          expect(prepayment).toBeNull()
        }
        // Each row is exactly one shape or refused: never both.
        expect(prepayment === null || table === null).toBe(true)
      }),
    )
  })

  it('refuses a prepayment that carries a table, a sitting, or no reservation', () => {
    const bad = [
      { kind: 'prepayment', tableId: 'tb_1', sittingId: null, reservationId: 'rv_1' },
      { kind: 'prepayment', tableId: null, sittingId: 'st_1', reservationId: 'rv_1' },
      { kind: 'prepayment', tableId: null, sittingId: null, reservationId: null },
    ]
    for (const payment of bad)
      expect(() => prepaymentOf(payment), JSON.stringify(payment)).toThrow()
  })
})

describe("a held prepayment's next step (#582; D136)", () => {
  const at = (status: string, deletedAt: Date | null = null) => ({ status, deletedAt })

  it('is taken once the booking is confirmed, let go once it is not, and waits on a request', () => {
    expect(prepaymentNextStep(at('requested'))).toBe('wait')
    for (const status of ['reserved', 'waiting', 'seated', 'finished', 'no_show', 'not_seated']) {
      expect(prepaymentNextStep(at(status)), status).toBe('capture')
    }
    for (const status of ['declined', 'cancelled', 'something_new']) {
      expect(prepaymentNextStep(at(status)), status).toBe('release')
    }
  })

  it('lets it go for a booking that is gone, whatever its status said', () => {
    expect(prepaymentNextStep(null)).toBe('release')
    expect(prepaymentNextStep(at('reserved', new Date()))).toBe('release')
    expect(prepaymentNextStep(at('requested', new Date()))).toBe('release')
  })

  it('lets it go once the money is on the record another way, even a capture already due (#583)', () => {
    for (const prepayMethod of ['cash', 'card', 'bank_transfer']) {
      for (const status of ['requested', 'reserved', 'seated']) {
        const reservation = { ...at(status), prepayMethod }
        expect(prepaymentNextStep(reservation), `${prepayMethod} ${status}`).toBe('release')
        expect(prepaymentNextStep(reservation, true), `${prepayMethod} due`).toBe('release')
      }
    }
    // The hold's own capture (`online`) and no method at all change nothing.
    expect(prepaymentNextStep({ ...at('reserved'), prepayMethod: 'online' })).toBe('capture')
    expect(prepaymentNextStep({ ...at('requested'), prepayMethod: null })).toBe('wait')
  })

  it('lets it go once an earlier prepayment of the booking was charged after all (#1290)', () => {
    for (const status of ['requested', 'reserved', 'seated', 'cancelled']) {
      expect(prepaymentNextStep(at(status), false, true), status).toBe('release')
      expect(prepaymentNextStep(at(status), true, true), `${status} due`).toBe('release')
    }
  })

  it('takes the sheet amount, never above what the card holds', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.option(fc.integer({ min: 1, max: 10_000_000 }), { nil: null }),
        (held, sheet) => {
          const taken = prepaymentCaptureMinor({ amountMinor: held }, { prepayMinor: sheet })
          expect(taken).not.toBeNull()
          expect(Number.isInteger(taken)).toBe(true)
          expect(taken).toBeLessThanOrEqual(held)
          expect(taken).toBe(sheet === null ? held : Math.min(held, sheet))
        },
      ),
    )
    expect(prepaymentCaptureMinor({ amountMinor: null }, { prepayMinor: 500 })).toBeNull()
  })
})
