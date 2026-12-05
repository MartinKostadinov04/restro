// The idle check's schedule (D192, #925): due inside service hours and not outside, skipped after
// another good call and while the breaker probes, about a minute apart within the breaker's ±20 %,
// and 15–20 s after a failed check.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import { BREAKER } from './breaker'
import {
  firstIdleCheckAt,
  IDLE_CHECK,
  type IdleCheckInput,
  type IdleCheckOutcome,
  idleCheckStep,
  inServiceHours,
  nextIdleCheckAt,
} from './idle-check'

const S = 1000
const mid = () => 0.5

// Open Friday and Saturday 22:00, last orders 04:30, closing 05:30 (Sofia, the service day ends
// 07:00). Friday 2026-10-23 opens at 19:00Z (summer time) and closes 05:30 Saturday, 02:30Z.
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const CLOCK = {
  timeZone: 'Europe/Sofia',
  dayEndsAt: '07:00',
  hours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: NIGHT, sat: NIGHT },
}

/** A quiet connection inside service hours, never checked. */
const quiet = (over: Partial<IdleCheckInput> = {}): IdleCheckInput => ({
  now: 1_000_000,
  inService: true,
  probing: false,
  lastGoodAt: null,
  lastCheckAt: null,
  dueAt: null,
  ...over,
})

describe('service hours', () => {
  it('runs from opening to closing in the venue’s zone, and not outside', () => {
    expect(inServiceHours(new Date('2026-10-23T18:59:59Z'), CLOCK)).toBe(false)
    expect(inServiceHours(new Date('2026-10-23T19:00:00Z'), CLOCK)).toBe(true)
    // Past midnight, past last orders: the same night until closing.
    expect(inServiceHours(new Date('2026-10-23T23:30:00Z'), CLOCK)).toBe(true)
    expect(inServiceHours(new Date('2026-10-24T02:00:00Z'), CLOCK)).toBe(true)
    expect(inServiceHours(new Date('2026-10-24T02:29:59Z'), CLOCK)).toBe(true)
    expect(inServiceHours(new Date('2026-10-24T02:30:00Z'), CLOCK)).toBe(false)
    // A day in between, and a closed night.
    expect(inServiceHours(new Date('2026-10-24T12:00:00Z'), CLOCK)).toBe(false)
    expect(inServiceHours(new Date('2026-10-22T20:00:00Z'), CLOCK)).toBe(false)
  })

  it('is never in service hours for a venue that opens no weekday', () => {
    const none = { ...CLOCK, hours: DEFAULT_ORDERING_SETTINGS.serviceHours }
    expect(inServiceHours(new Date('2026-10-23T20:00:00Z'), none)).toBe(false)
  })
})

describe('idleCheckStep', () => {
  it('is due inside service hours and stops outside them', () => {
    expect(idleCheckStep(quiet(), mid)).toEqual({ kind: 'check' })
    expect(idleCheckStep(quiet({ inService: false }), mid)).toEqual({
      kind: 'stop',
      reason: 'outside_hours',
    })
  })

  it('stops while the connection is paused or its breaker probes it', () => {
    expect(idleCheckStep(quiet({ probing: true }), mid)).toEqual({
      kind: 'stop',
      reason: 'probing',
    })
  })

  it('waits for its time', () => {
    const now = 1_000_000
    expect(idleCheckStep(quiet({ now, dueAt: now + 5 * S }), mid)).toEqual({
      kind: 'wait',
      reason: 'not_due',
      at: now + 5 * S,
    })
    expect(idleCheckStep(quiet({ now, dueAt: now }), mid)).toEqual({ kind: 'check' })
  })

  it('is skipped after another good call within the last minute, until a minute after it', () => {
    const now = 1_000_000
    const lastGoodAt = now - 30 * S
    const step = idleCheckStep(quiet({ now, lastGoodAt, lastCheckAt: now - 50 * S }), mid)
    expect(step).toEqual({ kind: 'wait', reason: 'recent_call', at: lastGoodAt + IDLE_CHECK.gapMs })
    // Never earlier than a minute after the call, whatever the jitter draws.
    for (const draw of [0, 0.25, 0.999]) {
      const drawn = idleCheckStep(quiet({ now, lastGoodAt }), () => draw)
      expect(drawn.kind).toBe('wait')
      if (drawn.kind === 'wait') {
        expect(drawn.at).toBeGreaterThanOrEqual(lastGoodAt + IDLE_CHECK.quietMs)
      }
    }
    // A minute after the call, the check is due.
    expect(idleCheckStep(quiet({ now, lastGoodAt: now - IDLE_CHECK.quietMs }), mid)).toEqual({
      kind: 'check',
    })
  })

  it('is not put off by its own last good answer', () => {
    const now = 1_000_000
    // The check's own good answer is the last good call: the next one goes about a minute on.
    expect(
      idleCheckStep(quiet({ now, lastGoodAt: now - 50 * S, lastCheckAt: now - 50 * S }), mid),
    ).toEqual({ kind: 'check' })
  })
})

describe('the gaps', () => {
  it('a check about a minute after a good one, within the breaker’s ±20 %', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        fc.constantFrom<IdleCheckOutcome>('good', 'no_turn'),
        (draw, outcome) => {
          const now = 5_000_000
          for (const at of [
            nextIdleCheckAt(outcome, now, () => draw),
            firstIdleCheckAt(now, () => draw),
          ]) {
            expect(at - now).toBeGreaterThanOrEqual(IDLE_CHECK.gapMs * (1 - BREAKER.jitter))
            expect(at - now).toBeLessThanOrEqual(IDLE_CHECK.gapMs * (1 + BREAKER.jitter))
          }
        },
      ),
    )
    expect(nextIdleCheckAt('good', 0, mid)).toBe(IDLE_CHECK.gapMs)
  })

  it('15–20 s after a failed or refused check', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        fc.constantFrom<IdleCheckOutcome>('bad', 'refused'),
        (draw, outcome) => {
          const gap = nextIdleCheckAt(outcome, 0, () => draw)
          expect(gap).toBeGreaterThanOrEqual(15 * S)
          expect(gap).toBeLessThanOrEqual(20 * S)
        },
      ),
    )
    expect(nextIdleCheckAt('bad', 0, () => 0)).toBe(15 * S)
  })

  it('a dropped check keeps the 15–20 s pace while the connection is failing', () => {
    // Failures at 0 s and 18 s, then a check that got no turn at 36 s: the next is 15–20 s on,
    // not a minute, so the breaker decides on time.
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), (draw) => {
        const gap = nextIdleCheckAt('no_turn', 36 * S, () => draw, true) - 36 * S
        expect(gap).toBeGreaterThanOrEqual(15 * S)
        expect(gap).toBeLessThanOrEqual(20 * S)
      }),
    )
    // Not failing: a dropped check waits its minute.
    expect(nextIdleCheckAt('no_turn', 0, mid, false)).toBe(IDLE_CHECK.gapMs)
  })
})
