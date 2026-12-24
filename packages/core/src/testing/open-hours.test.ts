import { describe, expect, it } from 'vitest'

import { serviceHoursProblem, WEEKDAYS } from '../ordering-settings'
import { outsideHours, serviceNightAt } from '../service-hours'
import { openHoursAround } from './open-hours'

const MINUTE = 60_000
/** At least this much of the night is left when a test starts. */
const LEFT_MINUTES = 150

describe('openHoursAround', () => {
  it.each([
    ['Europe/Sofia', '2026-12-11T00:00:00Z'],
    ['America/New_York', '2026-07-03T00:00:00Z'],
  ])('is open, and stays so for hours, at every minute of a day in %s', (timeZone, midnight) => {
    for (let minute = 0; minute < 24 * 60; minute++) {
      const now = new Date(Date.parse(midnight) + minute * MINUTE)
      const { serviceDayEndsAt: dayEndsAt, serviceHours: hours } = openHoursAround(now, timeZone)
      const clock = { timeZone, dayEndsAt, hours }
      for (const at of [now, new Date(now.getTime() + (LEFT_MINUTES - 1) * MINUTE)]) {
        expect(serviceNightAt(at, clock).phase, at.toISOString()).toBe('open')
        expect(outsideHours(at, clock), at.toISOString()).toBeNull()
      }
    }
  })

  it('gives hours the owner could save', () => {
    for (const iso of ['2026-12-11T12:00:00Z', '2026-12-11T04:59:00Z']) {
      const { serviceDayEndsAt, serviceHours } = openHoursAround(new Date(iso), 'Europe/Sofia')
      for (const day of WEEKDAYS) {
        const hours = serviceHours[day]
        if (hours === null) throw new Error('closed')
        expect(serviceHoursProblem(hours, serviceDayEndsAt)).toBeNull()
      }
    }
  })
})
