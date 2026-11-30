// The prepaid party's credit and its reserve as pure functions (D180, #648): the credit is never
// negative and never more than the club holds, and no payment the reserve lets through, one after
// another, ever leaves the party's open lines below the credit (rule 5's direction, rule 8).
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  billLeftMinor,
  openLeftMinor,
  prepaidCreditMinor,
  type ReserveBill,
  reserveHolds,
} from './prepaid-credit'

const MAX_MINOR = 1_000_000

const money = fc.record({
  amountMinor: fc.integer({ min: 0, max: MAX_MINOR }),
  refundedMinor: fc.integer({ min: 0, max: MAX_MINOR }),
  returned: fc.constantFrom('none', 'kept', 'to_give_back', 'given_back') as fc.Arbitrary<
    'none' | 'kept' | 'to_give_back' | 'given_back'
  >,
})

/** A plain bill: its lines are its total, nothing paid at the POS, nobody paying it whole. */
const plainBill = fc
  .array(fc.integer({ min: 1, max: 50_000 }), { minLength: 1, maxLength: 8 })
  .map((amounts) => ({ amounts }))

describe('prepaidCreditMinor', () => {
  it('is never negative, never more than the club holds, and an integer', () => {
    fc.assert(
      fc.property(
        fc.option(money, { nil: null }),
        fc.integer({ min: 0, max: 2 * MAX_MINOR }),
        (record, deducted) => {
          const credit = prepaidCreditMinor(record, deducted)
          expect(Number.isSafeInteger(credit)).toBe(true)
          expect(credit).toBeGreaterThanOrEqual(0)
          if (record !== null) {
            expect(credit).toBeLessThanOrEqual(
              Math.max(0, record.amountMinor - record.refundedMinor),
            )
          }
        },
      ),
    )
  })

  it('is nothing for money given back or no money at all', () => {
    expect(prepaidCreditMinor(null)).toBe(0)
    expect(
      prepaidCreditMinor({ amountMinor: 20_000, refundedMinor: 0, returned: 'given_back' }),
    ).toBe(0)
  })

  it('is what the club holds less the provider’s refunds, with nothing deducted yet', () => {
    expect(prepaidCreditMinor({ amountMinor: 20_000, refundedMinor: 0, returned: 'none' })).toBe(
      20_000,
    )
    expect(
      prepaidCreditMinor({ amountMinor: 20_000, refundedMinor: 5_000, returned: 'kept' }),
    ).toBe(15_000)
    expect(
      prepaidCreditMinor({ amountMinor: 20_000, refundedMinor: 0, returned: 'none' }, 25_000),
    ).toBe(0)
  })
})

describe('the reserve', () => {
  it('Maria’s party: €200 prepaid, €540 ordered — the whole bill is refused, €340 goes', () => {
    const bill = (picked: readonly boolean[]): ReserveBill => ({
      totalMinor: 54_000,
      paidMinor: 0,
      inFlight: false,
      lines: [30_000, 20_000, 4_000].map((amountMinor, index) => ({
        amountMinor,
        claimed: false,
        picked: picked[index] ?? false,
      })),
    })
    expect(reserveHolds(20_000, [bill([true, true, true])])).toBe(false)
    expect(reserveHolds(20_000, [bill([true, false, true])])).toBe(true)
    expect(reserveHolds(20_000, [bill([true, true, false])])).toBe(false)
    // No credit, no reserve.
    expect(reserveHolds(0, [bill([true, true, true])])).toBe(true)
  })

  it('lets through exactly the plain payments that leave at least the credit', () => {
    fc.assert(
      fc.property(
        fc.array(plainBill, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.infiniteStream(fc.boolean()),
        (plain, credit, coin) => {
          const bills: ReserveBill[] = plain.map(({ amounts }) => ({
            totalMinor: amounts.reduce((a, b) => a + b, 0),
            paidMinor: 0,
            inFlight: false,
            lines: amounts.map((amountMinor) => ({
              amountMinor,
              claimed: false,
              picked: coin.next().value,
            })),
          }))
          const staying = bills
            .flatMap((bill) => bill.lines)
            .filter((line) => !line.picked)
            .reduce((sum, line) => sum + line.amountMinor, 0)
          expect(reserveHolds(credit, bills)).toBe(credit <= 0 || staying >= credit)
        },
      ),
    )
  })

  it('never lets lines ticked one payment at a time take the party below its credit', () => {
    fc.assert(
      fc.property(
        fc.array(plainBill, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 1, max: 100_000 }),
        fc.array(fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), { maxLength: 12 }),
        (plain, credit, payments) => {
          const lines = plain.flatMap(({ amounts }, billIndex) =>
            amounts.map((amountMinor) => ({ billIndex, amountMinor, claimed: false })),
          )
          const reserveBills = (picked: ReadonlySet<number>): ReserveBill[] =>
            plain.map(({ amounts }, billIndex) => ({
              totalMinor: amounts.reduce((a, b) => a + b, 0),
              paidMinor: 0,
              inFlight: false,
              lines: lines
                .map((line, index) => ({ ...line, index }))
                .filter((line) => line.billIndex === billIndex)
                .map((line) => ({
                  amountMinor: line.amountMinor,
                  claimed: line.claimed,
                  picked: picked.has(line.index),
                })),
            }))
          const openBefore = openLeftMinor(reserveBills(new Set()))
          for (const pick of payments) {
            const picked = new Set(
              pick.map((n) => n % lines.length).filter((index) => !(lines[index]?.claimed ?? true)),
            )
            if (picked.size === 0) continue
            if (!reserveHolds(credit, reserveBills(picked))) continue
            for (const index of picked) {
              const line = lines[index]
              if (line !== undefined) line.claimed = true
            }
            // A payment was let through: what stays open still covers the credit.
            expect(openLeftMinor(reserveBills(new Set()))).toBeGreaterThanOrEqual(credit)
          }
          // Whatever was let through, nothing let the party fall from covered to not covered.
          if (openBefore >= credit) {
            expect(openLeftMinor(reserveBills(new Set()))).toBeGreaterThanOrEqual(credit)
          }
        },
      ),
    )
  })

  it('never counts more of a bill than its open lines or what is owed on it', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -100_000, max: 200_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        fc.boolean(),
        fc.array(
          fc.record({
            amountMinor: fc.integer({ min: -20_000, max: 50_000 }),
            claimed: fc.boolean(),
            picked: fc.boolean(),
          }),
          { maxLength: 8 },
        ),
        (totalMinor, paidMinor, inFlight, lines) => {
          const left = billLeftMinor({ totalMinor, paidMinor, inFlight, lines })
          const sum = (keep: (line: (typeof lines)[number]) => boolean) =>
            lines.filter(keep).reduce((a, line) => a + line.amountMinor, 0)
          expect(left).toBeGreaterThanOrEqual(0)
          expect(left).toBeLessThanOrEqual(
            Math.max(
              0,
              sum((line) => !line.claimed && !line.picked),
            ),
          )
          expect(left).toBeLessThanOrEqual(
            Math.max(0, totalMinor - paidMinor - sum((line) => line.picked)),
          )
          if (inFlight) expect(left).toBe(0)
        },
      ),
    )
  })
})
