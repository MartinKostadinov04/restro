import { newId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { chooseOpeningVenue, lastVenueFromCookie } from './last-venue'

const A = newId('vn')
const B = newId('vn')
const FOREIGN = newId('vn')

describe('chooseOpeningVenue (D158)', () => {
  it('opens the only venue the person can open, with or without a cookie', () => {
    expect(chooseOpeningVenue([A], undefined)).toBe(A)
    expect(chooseOpeningVenue([A], B)).toBe(A)
  })

  it('opens the last venue used when there are several and the person can still open it', () => {
    expect(chooseOpeningVenue([A, B], B)).toBe(B)
  })

  it('shows the list when there are several and nothing is remembered', () => {
    expect(chooseOpeningVenue([A, B], undefined)).toBeNull()
    expect(chooseOpeningVenue([A, B], null)).toBeNull()
  })

  it('never opens a venue the person lost (role removed, deleted, module off)', () => {
    expect(chooseOpeningVenue([A, B], FOREIGN)).toBeNull()
  })

  it("never opens a forged cookie naming another organisation's venue", () => {
    expect(chooseOpeningVenue([A, B], FOREIGN)).toBeNull()
    expect(chooseOpeningVenue([], FOREIGN)).toBeNull()
  })

  it.each(['', 'vn_short', 'nd_0123456789012345678901', `${A} `, '<script>', '../x'])(
    'ignores a cookie that is not a venue id: %j',
    (value) => {
      expect(lastVenueFromCookie(value)).toBeNull()
      expect(chooseOpeningVenue([A, B], value)).toBeNull()
    },
  )
})
