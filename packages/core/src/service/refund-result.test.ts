import { describe, expect, it } from 'vitest'

import { refundedInFull } from './refund-result'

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
