// Gives the Tonight test club other opening hours, or puts its own back, for the night's end test
// (#332, #1074) and the test of opening tables outside the hours (#1338). scripts/seed-tonight-e2e.ts
// makes the club, open at whatever hour it is seeded. Run by the test itself, as the database owner:
//
//   set     the club open every weekday with its closing hour about three hours ahead, and its
//           service day ending the minute after that (scripts/lib/night-end-clock.ts works the
//           figures out from the club's own clock, because no fixed closing hour is ahead of the
//           runner at every hour of the day). Prints, as one line of JSON, the closing hour it
//           chose, the service day's new end, and `was`: the clock it replaced.
//   none    no weekday opened, so every moment is outside opening hours. The service day keeps its
//           end. Prints `was`.
//   clear   <was>: the club's ordering settings and `service_day_ends_at` put back to what `set` or
//           `none` replaced. The value is given rather than assumed, so the club is left as it was
//           found and not as this file guesses.
//
// Why `clear` restores the day's end: fourteen other specs share this club, and their seeds date
// "tonight" by its service day (scripts/seed-tonight-e2e.ts), so a club left with a shifted day end
// would strand the next spec's rows.
//
// A venue's settings are written by Settings' own path in the app; a fixture in an `e2e` folder is
// where a test sets them up, as reservations-state.ts does. Refuses a database not on this machine.
import { DEFAULT_ORDERING_SETTINGS, serviceHoursProblem } from '@restro/core'
import pg from 'pg'
import { z } from 'zod'

import { assertDevEnvironment } from '../scripts/lib/guard'
import { nightEndHours } from '../scripts/lib/night-end-clock'

const [state, restore] = process.argv.slice(2)
if (state !== 'set' && state !== 'none' && state !== 'clear') {
  console.error('night-end-hours <set|none|clear>')
  process.exit(1)
}
if (state === 'clear' && !restore) {
  console.error('night-end-hours clear <was>: the value set or none printed')
  process.exit(1)
}

const url = process.env.DATABASE_URL_OWNER
if (!url) throw new Error('night-end-hours needs DATABASE_URL_OWNER (see .env.example).')
assertDevEnvironment({ ...process.env, DATABASE_URL: url })
const owner = new pg.Pool({ connectionString: url, max: 1 })

/** Writes the club's ordering settings (null: none stored) and its service day's end. */
async function writeClock(venueId: string, ordering: unknown, dayEndsAt: string): Promise<void> {
  await owner.query(
    `update restro.venues
       set settings = case when $2::jsonb is null then settings - 'ordering'
                           else jsonb_set(coalesce(settings, '{}'::jsonb), '{ordering}', $2::jsonb) end,
           service_day_ends_at = $3
     where id = $1`,
    [venueId, ordering === null ? null : JSON.stringify(ordering), dayEndsAt],
  )
}

try {
  const { rows } = await owner.query<{
    id: string
    timezone: string
    service_day_ends_at: string
    ordering: unknown
  }>(
    `select id, timezone, service_day_ends_at, settings -> 'ordering' as ordering
       from restro.venues where slug = 'tonight-club'`,
  )
  const venue = rows[0]
  if (!venue)
    throw new Error('Run scripts/seed-tonight-e2e.ts seed first: there is no Tonight Club.')
  // What `clear` is given back: opaque to the test that carries it.
  const was = JSON.stringify({ ordering: venue.ordering, dayEndsAt: venue.service_day_ends_at })
  if (state === 'set') {
    const chosen = nightEndHours(new Date(), venue.timezone)
    const day = { opens: chosen.opens, lastOrders: chosen.lastOrders, closes: chosen.closes }
    const problem = serviceHoursProblem(day, chosen.dayEndsAt)
    if (problem !== null) throw new Error(`night-end-hours: ${problem}`)
    const ordering = {
      ...DEFAULT_ORDERING_SETTINGS,
      serviceHours: { mon: day, tue: day, wed: day, thu: day, fri: day, sat: day, sun: day },
    }
    await writeClock(venue.id, ordering, chosen.dayEndsAt)
    console.log(JSON.stringify({ closes: chosen.closes, dayEndsAt: chosen.dayEndsAt, was }))
  } else if (state === 'none') {
    await writeClock(venue.id, DEFAULT_ORDERING_SETTINGS, venue.service_day_ends_at)
    console.log(JSON.stringify({ was }))
  } else {
    const before = z
      .object({ ordering: z.unknown(), dayEndsAt: z.string() })
      .parse(JSON.parse(restore ?? ''))
    await writeClock(venue.id, before.ordering ?? null, before.dayEndsAt)
  }
} finally {
  await owner.end()
}
