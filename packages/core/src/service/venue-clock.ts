import { readOrderingSettings } from '../ordering-settings'
import type { ServiceClock } from '../service-hours'

/** The venue's clock, as a service command or read takes it from the venue's own settings. */
export function venueClock(venue: {
  readonly timezone: string
  readonly serviceDayEndsAt: string
  readonly settings: Readonly<Record<string, unknown>>
}): ServiceClock {
  return {
    timeZone: venue.timezone,
    dayEndsAt: venue.serviceDayEndsAt,
    hours: readOrderingSettings(venue.settings).serviceHours,
  }
}
