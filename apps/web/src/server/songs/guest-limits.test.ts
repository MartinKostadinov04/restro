// What a network may do in a window on the song endpoints (#962). A network is a whole room behind
// one address, so what is proved here is that the busiest night the limits are designed for passes
// untouched, and that the refusal falls at the budget's own action. The limiter's own machinery is
// proved in `../guard/network-volume.test.ts`; this file drives the figures that actually run.
import { describe, expect, it } from 'vitest'

import { VolumeLimiter, type VolumeLimits } from '../guard/network-volume'
import { SONG_ASK_LIMITS, SONG_READ_LIMITS } from './guest-api'

const MINUTE = 60_000
const NET = '203.0.113.7'

/** The ceiling (#962): 600 guests behind one address, 300 acting, 150 with a live request. */
const CEILING = {
  /** The guests acting in the window, and the actions each at their busiest: ask, second asks. */
  writes: 300 * 5,
  /** The live requests polling state every 6 s, over the ten minutes. */
  stateReads: 150 * 100,
  /** The card steps open, each polling every 2 s for two minutes. */
  paymentReads: 20 * (2 * 30),
} as const

function room(limits: VolumeLimits) {
  const clock = { now: 0 }
  return { clock, limiter: new VolumeLimiter(limits, () => clock.now) }
}

/** Records `actions` from one network at the clock as it stands; how many were refused. */
function drive(limiter: VolumeLimiter, actions: number): number {
  let refused = 0
  for (let action = 0; action < actions; action += 1) {
    if (limiter.record(NET).verdict.kind !== 'ok') refused += 1
  }
  return refused
}

describe('the write budget of the song endpoints', () => {
  it('carries the busiest room it is designed for, and refuses at its 3,000th action', () => {
    const { clock, limiter } = room(SONG_ASK_LIMITS)
    // The ceiling's writes, minute by minute through the window.
    for (let minute = 0; minute < 10; minute += 1) {
      clock.now = minute * MINUTE
      expect(drive(limiter, CEILING.writes / 10)).toBe(0)
    }
    // From there to the budget: nothing has aged out of the window yet, so the 2,999th action of
    // the window still passes and the 3,000th is the block.
    expect(drive(limiter, SONG_ASK_LIMITS.blockAfter - 1 - CEILING.writes)).toBe(0)
    expect(limiter.record(NET)).toEqual({
      verdict: { kind: 'blocked', retryAfterSeconds: 15 * 60 },
      blockedNow: true,
    })
  })

  it('is twice the ceiling, so an ordinary busy night is nowhere near it', () => {
    expect(SONG_ASK_LIMITS.blockAfter).toBeGreaterThanOrEqual(CEILING.writes * 2)
  })
})

describe('the read budget of the song endpoints', () => {
  it('carries the ceiling’s polling, and refuses at its 40,000th read', () => {
    const { clock, limiter } = room(SONG_READ_LIMITS)
    for (let minute = 0; minute < 10; minute += 1) {
      clock.now = minute * MINUTE
      expect(drive(limiter, CEILING.stateReads / 10)).toBe(0)
    }
    expect(drive(limiter, CEILING.paymentReads)).toBe(0)
    const ceiling = CEILING.stateReads + CEILING.paymentReads
    expect(drive(limiter, SONG_READ_LIMITS.blockAfter - 1 - ceiling)).toBe(0)
    expect(limiter.record(NET)).toEqual({
      verdict: { kind: 'blocked', retryAfterSeconds: 15 * 60 },
      blockedNow: true,
    })
  })

  it('leaves more than double the ceiling’s polling spare', () => {
    expect(SONG_READ_LIMITS.blockAfter).toBeGreaterThan(
      (CEILING.stateReads + CEILING.paymentReads) * 2,
    )
  })
})
