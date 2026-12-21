// What a guest is shown as held (#735; rule 8): the `song_supports` row's amount, once, and never
// that amount added to anything. Since D203 a greeting is its own order with its own row and its
// own hold, so there is no share of another row's money to add to it either. Pure; the same figure
// against the database is proved in `greetings.test.ts`.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { shownMinorOf } from './guest'

describe('the amount a guest is shown for a request', () => {
  it('is the hold itself for a song, at a price that cannot match by chance', () => {
    expect(shownMinorOf({ isFree: false, supportAmount: 700 })).toBe(700)
  })

  it('is the hold itself for a greeting order, not double it', () => {
    expect(shownMinorOf({ isFree: false, supportAmount: 200 })).toBe(200)
  })

  it('is nothing for a free request', () => {
    expect(shownMinorOf({ isFree: true, supportAmount: 0 })).toBe(0)
  })

  it('never exceeds the hold behind it, whatever the prices (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.boolean(),
        fc.boolean(),
        (requestMinor, greetingMinor, free, standalone) => {
          // The hold is built the way ask.ts builds it.
          const hold = standalone ? greetingMinor : requestMinor + greetingMinor
          const shown = shownMinorOf({ isFree: free, supportAmount: hold })
          expect(shown).toBeLessThanOrEqual(hold)
          expect(shown).toBe(free ? 0 : hold)
        },
      ),
    )
  })
})
