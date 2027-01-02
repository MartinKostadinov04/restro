import { describe, expect, it } from 'vitest'

import {
  type RefundResultRow,
  refundedInFull,
  refundHeld,
  refundMadeInFull,
  refundMadeMinor,
  refundNotKnown,
  refundUnderWay,
  standingAnswer,
} from './refund-result'

describe('a payment refunded in full (#1388)', () => {
  it.each([
    [{ capturedMinor: 3000, refundedMinor: 3000 }, true],
    [{ capturedMinor: 3000, refundedMinor: 3001 }, true],
    [{ capturedMinor: 3000, refundedMinor: 2999 }, false],
    [{ capturedMinor: 3000, refundedMinor: 0 }, false],
    [{ capturedMinor: 3000 }, false],
    // Nothing was taken, so there is nothing to have refunded.
    [{ capturedMinor: 0, refundedMinor: 0 }, false],
    [{ capturedMinor: null, refundedMinor: 0 }, false],
    [{ refundedMinor: 0 }, false],
  ])('%j reads as %s', (row, full) => {
    expect(refundedInFull(row)).toBe(full)
  })
})

describe('what was made of a refunded total (#1398)', () => {
  it.each([
    [{ refundedMinor: 3000, heldMinor: 0 }, 3000, true],
    [{ refundedMinor: 3000, heldMinor: 3000 }, 0, false],
    [{ refundedMinor: 3000, heldMinor: 1000 }, 2000, false],
    // A total read before the held refund joined it never goes under nothing.
    [{ refundedMinor: 0, heldMinor: 1000 }, 0, false],
  ])('of %j, %i were made', (row, made, full) => {
    expect(refundMadeMinor(row)).toBe(made)
    expect(refundMadeInFull({ ...row, capturedMinor: 3000 })).toBe(full)
  })
})

describe('a refund the provider holds (#1398)', () => {
  const at = new Date('2026-10-29T21:00:00Z')
  const later = new Date('2026-10-29T22:00:00Z')
  const row = (over: Partial<RefundResultRow>): RefundResultRow => ({
    providerRefundRef: 're_1',
    failedAt: null,
    pendingAt: null,
    confirmedAt: null,
    unknownAt: null,
    answer: null,
    ...over,
  })

  it.each([
    ['held', { pendingAt: at }, true],
    // Written by the app before migration 0108, on a refund this one found held.
    ['held, with a confirmation beside it', { pendingAt: at, confirmedAt: at }, true],
    ['made', { confirmedAt: at }, false],
    ['held, then failed', { pendingAt: at, failedAt: at }, false],
    // Nobody knows how it ended (#1412): `recordNotKnown` writes both in one go, or keeps the first.
    ['held, then not known', { pendingAt: at, unknownAt: later }, false],
    ['not known from its first record on', { pendingAt: at, unknownAt: at }, false],
    ['not known, then shown as held again', { pendingAt: later, unknownAt: at }, true],
  ])('%s', (_, over, held) => {
    expect(refundHeld(row(over))).toBe(held)
    expect(refundUnderWay(row(over))).toBe(held)
  })

  it('leaves no person’s answer standing: the provider says how it ends', () => {
    const answered = { unknownAt: at, answer: 'refunded' }
    expect(standingAnswer(row(answered))).toBe('refunded')
    expect(standingAnswer(row({ ...answered, pendingAt: later }))).toBeNull()
  })

  it('lets a person’s answer stand while nobody knows how it ended (#1412)', () => {
    const notKnown = { pendingAt: at, unknownAt: later }
    expect(refundNotKnown(row(notKnown))).toBe(true)
    expect(standingAnswer(row({ ...notKnown, answer: 'refunded' }))).toBe('refunded')
    expect(refundNotKnown(row({ ...notKnown, answer: 'refunded' }))).toBe(false)
  })
})
