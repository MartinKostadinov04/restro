// A not-served line refunded on a bill that used a party's prepayment (D181, #683; rule 8): at its
// full price, first to the card(s) that paid the bill up to what each captured less what it got
// back, the card part split in proportion on a group payment (D160 2.15), and the rest to the
// booking's prepayment within what it captured less what it got back. The property: for any cards,
// any prepayment and any line, the parts sum to the line, none is above its bound, and the
// prepayment gets something only once the cards are at their room.
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { splitAdvanceRefundMinor } from './money'

describe("a line refunded on a bill that used the party's prepayment", () => {
  it("gives Ivan's €30 bottle back as €10 to his card and €20 to the booking's card", () => {
    // €210 bill, €200 off it, his card paid €10 of the bill and captured that.
    expect(
      splitAdvanceRefundMinor(3_000, [{ paidMinor: 1_000, roomMinor: 1_000 }], 20_000),
    ).toEqual({ cards: [1_000], prepaymentMinor: 2_000 })
  })

  it('gives his card all it captured, his tip included, and the rest to the booking', () => {
    // He paid €10 of the bill and a €2 tip: €12 back to his card, €18 to the booking's, €30 in all.
    expect(
      splitAdvanceRefundMinor(3_000, [{ paidMinor: 1_000, roomMinor: 1_200 }], 20_000),
    ).toEqual({ cards: [1_200], prepaymentMinor: 1_800 })
  })

  it('takes a second bottle wholly off the prepayment once the card has nothing left', () => {
    expect(splitAdvanceRefundMinor(3_000, [{ paidMinor: 1_000, roomMinor: 0 }], 18_000)).toEqual({
      cards: [0],
      prepaymentMinor: 3_000,
    })
  })

  it('leaves the prepayment alone where the card can take the whole line back', () => {
    expect(splitAdvanceRefundMinor(800, [{ paidMinor: 1_000, roomMinor: 1_000 }], 20_000)).toEqual({
      cards: [800],
      prepaymentMinor: 0,
    })
  })

  it('splits the card part across a group payment in proportion, then the rest to the prepayment', () => {
    // Two guests paid 60 and 40 of the bill: €1.50 of a €3.00 line is theirs, 0.90 and 0.60.
    expect(
      splitAdvanceRefundMinor(
        300,
        [
          { paidMinor: 90, roomMinor: 90 },
          { paidMinor: 60, roomMinor: 60 },
        ],
        20_000,
      ),
    ).toEqual({ cards: [90, 60], prepaymentMinor: 150 })
  })

  it('refuses a line the cards and the prepayment together cannot take back', () => {
    expect(splitAdvanceRefundMinor(3_000, [{ paidMinor: 1_000, roomMinor: 500 }], 2_000)).toBeNull()
  })

  it('refuses amounts that are not integer minor units', () => {
    expect(() => splitAdvanceRefundMinor(12.5, [], 100)).toThrow()
    expect(() => splitAdvanceRefundMinor(10, [{ paidMinor: 10, roomMinor: 1.5 }], 100)).toThrow()
    expect(() => splitAdvanceRefundMinor(10, [], -1)).toThrow()
  })

  it('for any cards, prepayment and line: sums to the line, each part within its bound', () => {
    const card = fc
      .record({
        paidMinor: fc.integer({ min: 1, max: 1_000_000 }),
        tipMinor: fc.integer({ min: 0, max: 200_000 }),
        backMinor: fc.integer({ min: 0, max: 1_300_000 }),
      })
      // What a card may still get back: what it captured (its part and its tip) less what it got
      // back already, never below nothing.
      .map(({ paidMinor, tipMinor, backMinor }) => ({
        paidMinor,
        roomMinor: paidMinor + tipMinor - Math.min(backMinor, paidMinor + tipMinor),
      }))
    fc.assert(
      fc.property(
        fc.array(card, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 7_000_000 }),
        (cards, prepaymentRoomMinor, lineMinor) => {
          const cardsRoom = cards.reduce((total, c) => total + c.roomMinor, 0)
          const split = splitAdvanceRefundMinor(lineMinor, cards, prepaymentRoomMinor)
          if (lineMinor > cardsRoom + prepaymentRoomMinor) {
            expect(split).toBeNull()
            return
          }
          expect(split).not.toBeNull()
          if (split === null) return
          expect(split.cards).toHaveLength(cards.length)
          // The parts sum to the line, at its full price.
          expect(split.cards.reduce((total, part) => total + part, split.prepaymentMinor)).toBe(
            lineMinor,
          )
          // Each part within its bound, and every part a whole number of minor units.
          for (const [index, part] of split.cards.entries()) {
            expect(Number.isSafeInteger(part) && part >= 0).toBe(true)
            expect(part).toBeLessThanOrEqual(cards[index]?.roomMinor ?? 0)
          }
          expect(Number.isSafeInteger(split.prepaymentMinor)).toBe(true)
          expect(split.prepaymentMinor).toBeGreaterThanOrEqual(0)
          expect(split.prepaymentMinor).toBeLessThanOrEqual(prepaymentRoomMinor)
          // The cards first: the prepayment is reached only once the cards are at their room.
          if (split.prepaymentMinor > 0) {
            expect(split.cards.reduce((total, part) => total + part, 0)).toBe(cardsRoom)
          }
        },
      ),
      { numRuns: 500 },
    )
  })
})
