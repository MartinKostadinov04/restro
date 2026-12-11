// The hours the night's end test gives the Tonight test club, worked out from the club's own clock
// (#1074). Pure: no database, no environment, nothing run on import — `night-end-hours.ts` writes
// them and `night-end-clock.test.ts` pins them under a frozen clock.
//
// **Why they cannot be fixed figures.** `endsEarly` (packages/core/src/service/night-end.ts) asks
// whether `now` is before that service day's closing instant, and the server reads its own clock for
// `now` (apps/web/src/server/tonight/actions.ts). So a fixed closing hour is ahead of now for most
// of the day and behind it for the rest: with the club's day ending at 07:00 and closing at 06:59,
// "ending the night now is ending it early" was false for exactly the minute 06:59:00-06:59:59 in
// the venue's time zone, which is the minute CI kept landing in. Any fixed pair leaves a window of
// width `dayEndsAt - closes`, and 06:59 already makes it the smallest window there is.
//
// So the figures move and the meaning stays: the club's service day is made to end about three hours
// from now, it opens as that day begins, and it closes the minute before the day ends. Whatever the
// hour the test runs at, ending the night now is ending it early, with hours to spare.

/** Minutes between the moment the hours are written and the closing hour they choose. */
export const CLOSING_AHEAD_MINUTES = 180

/** Minutes between last orders and the closing hour (the rule needs at least 15). */
export const LAST_ORDERS_BEFORE_CLOSE_MINUTES = 30

const MINUTES_PER_DAY = 24 * 60

export interface NightEndHours {
  /** The venue's `service_day_ends_at`, `HH:MM`. */
  readonly dayEndsAt: string
  readonly opens: string
  readonly lastOrders: string
  readonly closes: string
}

/** `HH:MM` for a minute counted from midnight, wrapped into the day. */
function clockAt(minutes: number): string {
  const inDay = ((minutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(Math.floor(inDay / 60))}:${pad(inDay % 60)}`
}

/** The minute of the day `now` falls in, read in `timeZone`. */
function minuteOfDay(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now)
  const read = (type: 'hour' | 'minute') => Number(parts.find((part) => part.type === type)?.value)
  return read('hour') * 60 + read('minute')
}

/**
 * The club's hours for a night whose closing hour is always ahead: a service day that ends
 * `CLOSING_AHEAD_MINUTES` from `now` in the venue's time zone, open from that day's start, last
 * orders `LAST_ORDERS_BEFORE_CLOSE_MINUTES` before closing, closing the minute before the day ends.
 */
export function nightEndHours(now: Date, timeZone: string): NightEndHours {
  const ends = minuteOfDay(now, timeZone) + CLOSING_AHEAD_MINUTES
  return {
    dayEndsAt: clockAt(ends),
    opens: clockAt(ends),
    lastOrders: clockAt(ends - LAST_ORDERS_BEFORE_CLOSE_MINUTES - 1),
    closes: clockAt(ends - 1),
  }
}
