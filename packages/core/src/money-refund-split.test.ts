// One refund split across the cards of a group payment (#546, D160 §3, 2.15; rule 8): in proportion
// to what each card paid, in integer minor units, the cents left by rounding to the card that paid
// the most, and never past what a card was charged less what it already got back. The property:
// for any cards and any refund up to what they can still take, the parts sum to the refund and none
// is above its card's room.
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type RefundCard, splitRefundMinor } from './money'

const ample = (paid: readonly number[]): RefundCard[] =>
  paid.map((paidMinor) => ({ paidMinor, roomMinor: paidMinor }))

describe('a refund split across the cards that paid', () => {
  it('gives four friends who paid 40, 30, 15 and 15 of €100 back 4.80, 3.60, 1.80 and 1.80 of €12', () => {
    expect(splitRefundMinor(1_200, ample([4_000, 3_000, 1_500, 1_500]))).toEqual([
      480, 360, 180, 180,
    ])
  })

  it('gives the cent left by rounding to the card that paid the most', () => {
    // €10 across three equal cards: 3.33 each, the cent to the first of the three (a tie).
    expect(splitRefundMinor(1_000, ample([2_000, 2_000, 2_000]))).toEqual([334, 333, 333])
    // 0.07 across 50 / 30 / 20: 3, 2, 1 rounded down, the cent to the one who paid 50.
    expect(splitRefundMinor(7, ample([5_000, 3_000, 2_000]))).toEqual([4, 2, 1])
    // The one who paid most is not the first card.
    expect(splitRefundMinor(7, ample([2_000, 3_000, 5_000]))).toEqual([1, 2, 4])
  })

  it('never passes a card its room, and splits the rest among the others in proportion', () => {
    // The card that paid most has 1 cent of room left: its share stops there, and 9.99 is split
    // 3:2 (5.994 and 3.996, rounded down), the cent left to the one who paid 30.
    const cards = [
      { paidMinor: 5_000, roomMinor: 1 },
      { paidMinor: 3_000, roomMinor: 3_000 },
      { paidMinor: 2_000, roomMinor: 2_000 },
    ]
    expect(splitRefundMinor(1_000, cards)).toEqual([1, 600, 399])
    // Every card at its room: the refund is exactly what is left.
    expect(
      splitRefundMinor(30, [
        { paidMinor: 10, roomMinor: 10 },
        { paidMinor: 10, roomMinor: 20 },
      ]),
    ).toEqual([10, 20])
  })

  it('refuses a refund above what the cards can still take, and one where nothing was paid', () => {
    expect(splitRefundMinor(101, [{ paidMinor: 100, roomMinor: 100 }])).toBeNull()
    expect(splitRefundMinor(100, [{ paidMinor: 0, roomMinor: 100 }])).toBeNull()
    expect(splitRefundMinor(0, ample([100, 200]))).toEqual([0, 0])
  })

  it('refuses amounts that are not integer minor units', () => {
    expect(() => splitRefundMinor(12.5, ample([100]))).toThrow()
    expect(() => splitRefundMinor(10, [{ paidMinor: 1.5, roomMinor: 10 }])).toThrow()
  })

  it('for any shares and any refund up to the room: sums to the refund, none above its room', () => {
    const card = fc.record({
      paidMinor: fc.integer({ min: 0, max: 1_000_000 }),
      already: fc.integer({ min: 0, max: 1_000_000 }),
      tip: fc.integer({ min: 0, max: 10_000 }),
    })
    fc.assert(
      fc.property(
        fc.array(card, { minLength: 1, maxLength: 12 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (raw, fraction) => {
          // What the card was charged (its part and tip) less what it already got back.
          const cards = raw.map(({ paidMinor, already, tip }) => {
            const charged = paidMinor + tip
            return { paidMinor, roomMinor: charged - Math.min(already, charged) }
          })
          const room = cards.reduce((total, c) => total + c.roomMinor, 0)
          const paid = cards.reduce((total, c) => total + c.paidMinor, 0)
          const refund = Math.floor(room * fraction)
          const split = splitRefundMinor(refund, cards)
          if (paid === 0 && refund > 0) {
            expect(split).toBeNull()
            return
          }
          expect(split).not.toBeNull()
          if (split === null) return
          expect(split).toHaveLength(cards.length)
          expect(split.reduce((total, part) => total + part, 0)).toBe(refund)
          for (const [index, part] of split.entries()) {
            expect(Number.isSafeInteger(part)).toBe(true)
            expect(part).toBeGreaterThanOrEqual(0)
            expect(part).toBeLessThanOrEqual(cards[index]?.roomMinor ?? -1)
          }
        },
      ),
    )
  })

  it('with room to spare, every card gets its proportion rounded down, the cents to the top payer', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (paid, wanted) => {
          const total = paid.reduce((sum, p) => sum + p, 0)
          const refund = Math.min(wanted, total)
          const split = splitRefundMinor(refund, ample(paid))
          expect(split).not.toBeNull()
          if (split === null) return
          const top = paid.indexOf(Math.max(...paid))
          for (const [index, part] of split.entries()) {
            const down = Number((BigInt(refund) * BigInt(paid[index] ?? 0)) / BigInt(total))
            if (index === top) {
              // The top payer takes the cents left by rounding: fewer than one per card.
              expect(part - down).toBeGreaterThanOrEqual(0)
              expect(part - down).toBeLessThan(paid.length)
            } else if (part !== down) {
              // Only when the top payer's room ran out does the next card take a cent more.
              expect(part - down).toBeGreaterThan(0)
              expect(split[top]).toBe(paid[top])
            }
          }
        },
      ),
    )
  })
})
