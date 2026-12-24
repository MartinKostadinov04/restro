// Opening hours for tests and test seeds that need a venue whose phones can order now, whatever the
// hour they run at (#1338: a venue with no hours is closed). Pure, so `open-hours.test.ts` pins it
// under every minute of a day.
import type { ServiceHours, ServiceHoursOfDay } from '../ordering-settings'

/** A venue open around the clock: what to store on it. */
export interface OpenHours {
  /** `venues.service_day_ends_at`, `HH:MM`. */
  readonly serviceDayEndsAt: string
  /** `venues.settings.ordering.serviceHours`: the same hours every weekday. */
  readonly serviceHours: ServiceHours
}

/** The hours that fill a service day: open as it starts, last orders and closing as it ends. */
const ENDS_AT_SEVEN: ServiceHoursOfDay = { opens: '07:00', lastOrders: '06:45', closes: '06:59' }
const ENDS_AT_NOON: ServiceHoursOfDay = { opens: '12:00', lastOrders: '11:45', closes: '11:59' }

/** The hours of the day (venue time) in which a night ending at 07:00 is over or nearly so. */
const NEAR_SEVEN = { from: 4, to: 7 } as const

const everyDay = (hours: ServiceHoursOfDay): ServiceHours => ({
  mon: hours,
  tue: hours,
  wed: hours,
  thu: hours,
  fri: hours,
  sat: hours,
  sun: hours,
})

/**
 * Hours that hold `now` with at least two and a half hours to go before last orders. The service
 * day keeps its usual end, 07:00, except when `now` is between 04:00 and 07:00 in the venue's zone:
 * then it ends at 12:00. No hours can cover a whole service day (last orders come 15 minutes before
 * its end), so near 07:00 the end has to move.
 */
export function openHoursAround(now: Date, timeZone: string): OpenHours {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit' }).format(now),
  )
  return hour >= NEAR_SEVEN.from && hour < NEAR_SEVEN.to
    ? { serviceDayEndsAt: '12:00', serviceHours: everyDay(ENDS_AT_NOON) }
    : { serviceDayEndsAt: '07:00', serviceHours: everyDay(ENDS_AT_SEVEN) }
}
