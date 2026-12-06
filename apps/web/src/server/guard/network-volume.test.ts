// The block-only volume limiter (#962): where its budget falls, how the window slides, its memory
// bound, and that what it keeps per network is a fixed handful of numbers however large the budget
// is. Pure: an injected clock, no I/O. The budgets themselves are proved where they are set
// (`../songs/guest-limits.test.ts`).
import { describe, expect, it } from 'vitest'

import { VolumeLimiter, type VolumeLimits } from './network-volume'

const SECOND = 1000
/** Small enough to drive by hand; the shape is the shape at any size. */
const LIMITS: VolumeLimits = {
  windowMs: SECOND,
  blockAfter: 10,
  blockMs: 5 * SECOND,
  maxNetworks: 100,
}
const NET = '203.0.113.7'

function limiterAt(start = 0, limits: VolumeLimits = LIMITS) {
  const clock = { now: start }
  return { clock, limiter: new VolumeLimiter(limits, () => clock.now) }
}

/** Records `actions` from one network at the clock as it stands; how many were refused. */
function drive(limiter: VolumeLimiter, actions: number, network = NET): number {
  let refused = 0
  for (let action = 0; action < actions; action += 1) {
    if (limiter.record(network).verdict.kind !== 'ok') refused += 1
  }
  return refused
}

describe('the volume limiter', () => {
  it('blocks at the budget’s own action, and the block runs its length', () => {
    const { clock, limiter } = limiterAt()
    expect(drive(limiter, 9)).toBe(0)
    expect(limiter.record(NET)).toEqual({
      verdict: { kind: 'blocked', retryAfterSeconds: 5 },
      blockedNow: true,
    })
    // Actions during the block neither lengthen it nor block again.
    clock.now += SECOND
    expect(limiter.record(NET)).toEqual({
      verdict: { kind: 'blocked', retryAfterSeconds: 4 },
      blockedNow: false,
    })
    clock.now = 5 * SECOND - 1
    expect(limiter.record(NET).verdict).toEqual({ kind: 'blocked', retryAfterSeconds: 1 })
    // Over, and the network starts from nothing.
    clock.now = 5 * SECOND
    expect(drive(limiter, 9)).toBe(0)
    expect(limiter.record(NET).blockedNow).toBe(true)
  })

  it('weighs the window before this one by how much of this one is left', () => {
    const { clock, limiter } = limiterAt()
    expect(drive(limiter, 5)).toBe(0)
    // Halfway into the next window, half of those five still stand (2.5), so the budget is met by
    // the eighth action of this window and not the seventh.
    clock.now = 1.5 * SECOND
    expect(drive(limiter, 7)).toBe(0)
    expect(limiter.record(NET).blockedNow).toBe(true)
  })

  it('counts nothing from a window it skipped', () => {
    const { clock, limiter } = limiterAt()
    expect(drive(limiter, 9)).toBe(0)
    // Two windows on, the old count is not the window before this one, so none of it stands.
    clock.now = 2 * SECOND
    expect(drive(limiter, 9)).toBe(0)
    expect(limiter.record(NET).blockedNow).toBe(true)
  })

  it('keeps each network apart, and forgets the least recently seen beyond its bound', () => {
    const { limiter } = limiterAt(0, { ...LIMITS, maxNetworks: 3 })
    for (const net of ['a', 'b', 'c']) limiter.record(net)
    expect(drive(limiter, 8, 'a')).toBe(0)
    expect(limiter.record('a').blockedNow).toBe(true)
    expect(limiter.record('b').verdict).toEqual({ kind: 'ok' })
    limiter.record('d')
    expect(limiter.size).toBe(3)
    // `c` was seen least recently and went; `a`'s block stays.
    expect(limiter.stateOf('c')).toBeUndefined()
    expect(limiter.record('a').verdict).toMatchObject({ kind: 'blocked' })
  })

  it('keeps a fixed handful of numbers per network, whatever the budget', () => {
    const { limiter: small } = limiterAt()
    const { limiter: large } = limiterAt(0, { ...LIMITS, blockAfter: 40_000 })
    expect(drive(small, 9)).toBe(0)
    expect(drive(large, 39_999)).toBe(0)
    // Four numbers and nothing else: no row, no timestamp, nothing per action. `toEqual` fails on
    // any further field, which is what makes this a proof rather than a sample.
    expect(small.stateOf(NET)).toEqual({ window: 0, count: 9, before: 0, blockedUntil: 0 })
    expect(large.stateOf(NET)).toEqual({ window: 0, count: 39_999, before: 0, blockedUntil: 0 })
    // So 4,444 times as many actions leave a state of the same size, bounded by a constant.
    const bound = JSON.stringify({
      window: Number.MAX_SAFE_INTEGER,
      count: Number.MAX_SAFE_INTEGER,
      before: Number.MAX_SAFE_INTEGER,
      blockedUntil: Number.MAX_SAFE_INTEGER,
    }).length
    expect(JSON.stringify(large.stateOf(NET)).length).toBeLessThanOrEqual(bound)
    expect(Object.keys(large.stateOf(NET) ?? {})).toEqual(Object.keys(small.stateOf(NET) ?? {}))
  })
})
