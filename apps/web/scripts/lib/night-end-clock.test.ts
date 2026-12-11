import {
  closingHourPassed,
  type ServiceClock,
  type ServiceHoursOfDay,
  serviceDate,
  serviceHoursOn,
  serviceHoursProblem,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  CLOSING_AHEAD_MINUTES,
  LAST_ORDERS_BEFORE_CLOSE_MINUTES,
  type NightEndHours,
  nightEndHours,
} from './night-end-clock'

// The night's end test needs one thing of the club's hours: that ending the night *now* is ending it
// early, whatever hour the runner starts at (#1074). That is a question about the server's clock, so
// it is settled here under a frozen one — over every minute of the day, rather than the minute CI
// happened to land in — instead of in a CI shard.
//
// The server asks it with `endsEarly` (packages/core/src/service/night-end.ts), which this file may
// not import: `@restro/core/service` is the service write path, and dependency-cruiser's
// `core-service-only-from-service-callers` keeps it to the worker and the web app's own server code.
// `closingHourPassed` is the same question in `@restro/core` itself — that service day had a closing
// time and it has gone by — where the service day has hours, so the hours are pinned through it
// instead. On a closed day the two differ: both are false before the negation below, so
// `endingNowIsEarly` would answer true where `endsEarly` answers false. Every clock here has hours
// on all seven days, as the fixture does (apps/web/e2e/night-end-hours.ts), so no test reaches
// that day.

const SOFIA = 'Europe/Sofia'

/** Midnight UTC on a Friday in December: Sofia is UTC+2 all month, so no change of offset. */
const MIDNIGHT_UTC = Date.parse('2026-12-11T00:00:00Z')
const MINUTE = 60_000
const MINUTES_IN_A_DAY = 24 * 60

/** The club's clock as the server reads it, with one day's hours on every weekday. */
function clockWith(hours: ServiceHoursOfDay, dayEndsAt: string): ServiceClock {
  return {
    timeZone: SOFIA,
    dayEndsAt,
    hours: { mon: hours, tue: hours, wed: hours, thu: hours, fri: hours, sat: hours, sun: hours },
  }
}

const dayOf = (chosen: NightEndHours): ServiceHoursOfDay => ({
  opens: chosen.opens,
  lastOrders: chosen.lastOrders,
  closes: chosen.closes,
})

/**
 * Whether ending the night at `now` would be ending it early, for a day with hours (all the fixture
 * writes): the closing hour is still ahead. Not the server's answer on a closed day.
 */
function endingNowIsEarly(now: Date, hours: ServiceHoursOfDay, dayEndsAt: string): boolean {
  const clock = clockWith(hours, dayEndsAt)
  return !closingHourPassed(serviceDate(now, SOFIA, dayEndsAt), now, clock)
}

/** How long after `now` that service day closes, in minutes. */
function minutesUntilClosing(now: Date, hours: ServiceHoursOfDay, dayEndsAt: string): number {
  const times = serviceHoursOn(serviceDate(now, SOFIA, dayEndsAt), clockWith(hours, dayEndsAt))
  if (times === null) throw new Error('the club is open every weekday: there are hours to read')
  return (times.closesAt.getTime() - now.getTime()) / MINUTE
}

/** Every minute of one Sofia day, half a minute in so the seconds of `now` count too. */
function everyMinuteOfADay(): Date[] {
  return Array.from(
    { length: MINUTES_IN_A_DAY },
    (_, minute) => new Date(MIDNIGHT_UTC + minute * MINUTE + MINUTE / 2),
  )
}

describe('the hours the night-end fixture writes', () => {
  it('leave the closing hour ahead at every minute of the day', () => {
    const tooLate = everyMinuteOfADay()
      .map((now) => ({ now, chosen: nightEndHours(now, SOFIA) }))
      .filter(({ now, chosen }) => !endingNowIsEarly(now, dayOf(chosen), chosen.dayEndsAt))
      .map(({ now, chosen }) => `${now.toISOString()}: closes ${chosen.closes}`)
    expect(tooLate).toEqual([])
  })

  it('leave it hours ahead, not minutes', () => {
    for (const now of everyMinuteOfADay()) {
      const chosen = nightEndHours(now, SOFIA)
      const ahead = minutesUntilClosing(now, dayOf(chosen), chosen.dayEndsAt)
      // The closing hour is the minute before the day ends, and the day is made to end
      // CLOSING_AHEAD_MINUTES from the whole minute `now` falls in.
      expect(ahead).toBeGreaterThan(CLOSING_AHEAD_MINUTES - 2)
      expect(ahead).toBeLessThanOrEqual(CLOSING_AHEAD_MINUTES - 1)
      expect(ahead).toBeGreaterThanOrEqual(120)
    }
  })

  it('are hours the venue itself would accept', () => {
    for (const now of everyMinuteOfADay()) {
      const chosen = nightEndHours(now, SOFIA)
      expect(serviceHoursProblem(dayOf(chosen), chosen.dayEndsAt)).toBeNull()
    }
  })

  it('put last orders before the closing hour by the stated gap', () => {
    const chosen = nightEndHours(new Date(MIDNIGHT_UTC), SOFIA)
    const minutes = (clock: string) => {
      const [hour, minute] = clock.split(':').map(Number) as [number, number]
      return hour * 60 + minute
    }
    const gap =
      (minutes(chosen.closes) - minutes(chosen.lastOrders) + MINUTES_IN_A_DAY) % MINUTES_IN_A_DAY
    expect(gap).toBe(LAST_ORDERS_BEFORE_CLOSE_MINUTES)
  })
})

describe('the fixed hours this replaced', () => {
  // 07:00 open, 06:30 last orders, 06:59 closing, on a club whose service day ends at 07:00: what
  // the fixture wrote until #1074. Kept here as the reason the figures now move — the closing hour
  // sat one minute before the service day rolled, so for that one minute the night could not be
  // ended early, and CI landed in it. These two also show the day-of assertions above are not
  // vacuous: the same reading says false where it should.
  const FIXED: ServiceHoursOfDay = { opens: '07:00', lastOrders: '06:30', closes: '06:59' }
  const DAY_ENDS = '07:00'

  it('are behind the clock in the minute before the service day rolls', () => {
    // 06:59:30 in Sofia.
    expect(endingNowIsEarly(new Date('2026-12-11T04:59:30Z'), FIXED, DAY_ENDS)).toBe(false)
  })

  it('are ahead of it again a minute later', () => {
    // 07:00:30 in Sofia.
    expect(endingNowIsEarly(new Date('2026-12-11T05:00:30Z'), FIXED, DAY_ENDS)).toBe(true)
  })

  it('are replaced by hours that are ahead at both of those instants', () => {
    for (const iso of ['2026-12-11T04:59:30Z', '2026-12-11T05:00:30Z']) {
      const now = new Date(iso)
      const chosen = nightEndHours(now, SOFIA)
      expect(endingNowIsEarly(now, dayOf(chosen), chosen.dayEndsAt)).toBe(true)
    }
  })
})
