// Rule 8 across a group payment's captures and refunds (D202, #1068; D160 §3; #546): each card is
// captured for its part, lines are refunded across the cards in proportion (`splitRefundMinor`),
// and when the share ends before the bill is paid each card's whole capture is given back
// (`share_ended`, bounded by `wholeCardRefundProblem`). The property: no card is ever refunded above
// what it was charged, a card's whole refund is refused once it is on its way (never twice), and
// the sums add up: every refund's parts sum to it, and what the cards got back sums to the line
// refunds plus the whole ones.
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { addMinor, splitRefundMinor, subtractMinor, sumSignedMinor } from '../money'
import { wholeCardRefundProblem } from './refund-line'

const DAY = '2026-12-11'

/** A captured card of the share, as the whole refund's bounds read it. */
const card = (capturedMinor: number, refundedMinor: number) => ({
  state: 'captured',
  providerPaymentRef: 'pi_card',
  capturedMinor,
  refundedMinor,
  serviceDate: DAY,
})

describe("a group payment's captures and refunds (rule 8)", () => {
  it('gives a card of €40 back its whole €40 once, and nothing above it', () => {
    const whole = (amountMinor: number, refundedMinor = 0, unsentMinor = 0) =>
      wholeCardRefundProblem({
        card: card(4_000, refundedMinor),
        amountMinor,
        unsentMinor,
        serviceDate: DAY,
      })
    expect(whole(4_000)).toBeNull()
    expect(whole(4_001)).toBe('refund_above_payment')
    // On its way already: a second one is refused.
    expect(whole(4_000, 0, 4_000)).toBe('refund_above_payment')
    // €4.80 of a line went back before: only the €35.20 left may.
    expect(whole(3_520, 480)).toBeNull()
    expect(whole(3_521, 480)).toBe('refund_above_payment')
    // Only a card Restro captured, only tonight.
    expect(
      wholeCardRefundProblem({
        card: { ...card(4_000, 0), state: 'held' },
        amountMinor: 4_000,
        unsentMinor: 0,
        serviceDate: DAY,
      }),
    ).toBe('payment_not_captured')
    expect(
      wholeCardRefundProblem({
        card: card(4_000, 0),
        amountMinor: 4_000,
        unsentMinor: 0,
        serviceDate: '2026-12-12',
      }),
    ).toBe('refund_not_tonight')
  })

  it('never refunds a card above its charge, and the sums add up', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 50, max: 20_000 }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 1, max: 6_000 }), { maxLength: 8 }),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        (captured, lines, unsent) => {
          const refunded = captured.map(() => 0)
          let linesMinor = 0
          for (const lineMinor of lines) {
            const split = splitRefundMinor(
              lineMinor,
              captured.map((paidMinor, index) => ({
                paidMinor,
                roomMinor: subtractMinor(paidMinor, refunded[index] ?? 0),
              })),
            )
            // Above what the cards can still take: refused, nothing moves.
            if (split === null) continue
            expect(sumSignedMinor(split)).toBe(lineMinor)
            for (const [index, part] of split.entries()) {
              expect(part).toBeGreaterThanOrEqual(0)
              refunded[index] = addMinor(refunded[index] ?? 0, part)
              expect(refunded[index]).toBeLessThanOrEqual(captured[index] ?? 0)
            }
            linesMinor = addMinor(linesMinor, lineMinor)
          }
          // The share ends before the bill is paid: each card's whole capture goes back.
          let wholeMinor = 0
          for (const [index, capturedMinor] of captured.entries()) {
            const before = refunded[index] ?? 0
            const left = subtractMinor(capturedMinor, before)
            // What went back before is either in the provider's total or still on its way.
            const onItsWay = unsent[index] === true ? before : 0
            const bounds = (amountMinor: number, extraUnsent = 0) =>
              wholeCardRefundProblem({
                card: card(capturedMinor, subtractMinor(before, onItsWay)),
                amountMinor,
                unsentMinor: addMinor(onItsWay, extraUnsent),
                serviceDate: DAY,
              })
            if (left === 0) {
              expect(bounds(1)).toBe('refund_above_payment')
              continue
            }
            expect(bounds(left)).toBeNull()
            expect(bounds(addMinor(left, 1))).toBe('refund_above_payment')
            // Never twice: with this one on its way, another is refused.
            expect(bounds(left, left)).toBe('refund_above_payment')
            refunded[index] = addMinor(before, left)
            wholeMinor = addMinor(wholeMinor, left)
          }
          for (const [index, capturedMinor] of captured.entries()) {
            expect(refunded[index]).toBe(capturedMinor)
          }
          expect(sumSignedMinor(refunded)).toBe(addMinor(linesMinor, wholeMinor))
          expect(sumSignedMinor(refunded)).toBe(sumSignedMinor(captured))
        },
      ),
      { numRuns: 300 },
    )
  })
})

it('deliberate failure to prove that checks goes red (#1318), removed in the next commit', () => {
  expect(1).toBe(2)
})
