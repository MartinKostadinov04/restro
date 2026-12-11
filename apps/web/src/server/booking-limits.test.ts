// What one network may do in a window on the booking endpoints (#975). A network is the client's
// address, and a venue's wi-fi or a mobile carrier's NAT is one address for a whole crowd, so what
// is proved here is that the busiest evening the budgets are designed for passes untouched, and
// that the refusal falls at the budget's own action. The limiter's own machinery is proved in
// `guard/network-volume.test.ts`; this file drives the figures that actually run, and rebuilds each
// figure from the ceiling it was derived from, so a budget cannot be moved without its arithmetic.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { NIGHT_LIMITS, PAYMENT_LIMITS, REQUEST_LIMITS } from './booking-api'
import { LINK_LIMITS } from './booking-link-api'
import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from './guard/network-volume'

const MINUTE = 60_000
const NET = '203.0.113.7'
const BOOKING_PAGE = fileURLToPath(new URL('../guest/booking-page.tsx', import.meta.url))

/**
 * The booking page's own poll interval while its card form is open, read out of the page rather
 * than copied, so the payment ceiling below cannot quietly drift from what the page really does.
 */
function prepaymentPollMs(): number {
  const match = /const PREPAYMENT_POLL_MS = ([\d_]+)/.exec(readFileSync(BOOKING_PAGE, 'utf8'))
  if (match?.[1] === undefined) throw new Error('booking-page.tsx has no PREPAYMENT_POLL_MS')
  return Number(match[1].replaceAll('_', ''))
}

/** The ceiling (#975): 200 guests behind one address, all acting inside one 10-minute window. */
const GUESTS = 200

const CEILING = {
  /** Each guest's sends at their busiest: the request, a correction, a resubmit after a refusal. */
  requests: GUESTS * 3,
  /** The nights each looks at while choosing a date. */
  nights: GUESTS * 10,
  /** A quarter of them reach a card step, each polling for up to two minutes. */
  payments: 50 * ((2 * MINUTE) / prepaymentPollMs()),
  /** Opens of the guest's own link: from the confirmation email, a re-open, a refresh. */
  links: GUESTS * 3,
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

/**
 * Spreads the ceiling's actions over the ten minutes of the window and then walks the rest of the
 * budget: nothing is refused until the budget's own action, which blocks for the block's length.
 */
function carriesThenBlocks(limits: VolumeLimits, ceiling: number): void {
  const { clock, limiter } = room(limits)
  const perMinute = Math.floor(ceiling / 10)
  for (let minute = 0; minute < 10; minute += 1) {
    clock.now = minute * MINUTE
    expect(drive(limiter, minute === 9 ? ceiling - perMinute * 9 : perMinute)).toBe(0)
  }
  // Nothing has aged out of the window yet, so the action before the budget still passes and the
  // budget's own action is the block.
  expect(drive(limiter, limits.blockAfter - 1 - ceiling)).toBe(0)
  expect(limiter.record(NET)).toEqual({
    verdict: { kind: 'blocked', retryAfterSeconds: 15 * 60 },
    blockedNow: true,
  })
}

describe('what one network may do on the booking endpoints (#975)', () => {
  it('carries the evening the request budget is designed for, and blocks at the budget', () => {
    carriesThenBlocks(REQUEST_LIMITS, CEILING.requests)
  })

  it('carries the nights that crowd looks at, and blocks at the budget', () => {
    carriesThenBlocks(NIGHT_LIMITS, CEILING.nights)
  })

  it('carries every card step’s polling, and blocks at the budget', () => {
    carriesThenBlocks(PAYMENT_LIMITS, CEILING.payments)
  })

  it('carries the opens of the guests’ own links, and blocks at the budget', () => {
    carriesThenBlocks(LINK_LIMITS, CEILING.links)
  })

  it('sets each budget at exactly twice its ceiling, which is what pays for the window’s edge', () => {
    expect(REQUEST_LIMITS.blockAfter).toBe(CEILING.requests * 2)
    expect(NIGHT_LIMITS.blockAfter).toBe(CEILING.nights * 2)
    expect(PAYMENT_LIMITS.blockAfter).toBe(CEILING.payments * 2)
    expect(LINK_LIMITS.blockAfter).toBe(CEILING.links * 2)
  })

  it('sets all four over one window, one block and one memory bound, with no further rung', () => {
    for (const limits of [REQUEST_LIMITS, NIGHT_LIMITS, PAYMENT_LIMITS, LINK_LIMITS]) {
      const { blockAfter, ...window } = limits
      expect(blockAfter).toBeGreaterThan(0)
      // `toEqual` over the rest: a challenge rung or any other field left behind fails here, and a
      // guest's only answer to an action over the budget stays the refusal it is today (D105).
      expect(window).toEqual(VOLUME_WINDOW)
    }
  })
})
