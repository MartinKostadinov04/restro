// The clock of the two song test clubs (#1324): the guest's (scripts/seed-songs-guest-e2e.ts) and
// the DJ's (scripts/seed-songs-e2e.ts). Pure, so `song-club-clock.test.ts` can pin it under a
// frozen clock. Both seeds read these, and so does the test.
//
// A song night is dated by the venue's service day, and the worker's `song-door-tick` closes a
// door once the venue's closing hour is near. With fixed figures both happen under a test at some
// hour of the day (#1324: a 05:00 closing closed the door of every run from 02:30 to 05:00 UTC in
// winter). So the clubs have **no service hours**, which leaves the automatic stop nothing to come
// to, and a service day that ends hours after the seeding, wherever the clock then stands.
import { DEFAULT_ORDERING_SETTINGS, type OrderingSettings } from '@restro/core'

import { nightEndHours } from './night-end-clock'

/** Closed on no schedule: no weekday has hours, so no closing hour and no automatic stop. */
export const SONG_CLUB_SERVICE_HOURS: OrderingSettings['serviceHours'] =
  DEFAULT_ORDERING_SETTINGS.serviceHours

/** The club's `service_day_ends_at` (`HH:MM` in its zone) for a seeding at `now`. */
export function songClubDayEndsAt(now: Date, timeZone: string): string {
  return nightEndHours(now, timeZone).dayEndsAt
}
