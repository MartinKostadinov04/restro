// Gives the Tonight test club a closing hour, or puts its clock back, for the night's end test
// (#332, #1074; scripts/seed-tonight-e2e.ts makes the club, which has no service hours of its own).
// Run by the test itself, as the database owner:
//
//   set     the club open every weekday with its closing hour about three hours ahead, and its
//           service day ending the minute after that (scripts/lib/night-end-clock.ts works the
//           figures out from the club's own clock, because no fixed closing hour is ahead of the
//           runner at every hour of the day). Prints, as one line of JSON, the closing hour it
//           chose, the service day's new end, and the `service_day_ends_at` it replaced.
//   clear   <was>: the club's ordering settings removed, as the seed leaves them (closed every
//           day), and `service_day_ends_at` put back to the value `set` printed. The value is given
//           rather than assumed, so the club is left as it was found and not as this file guesses.
//
// Why `clear` restores a column: fourteen other specs share this club, and their seeds date
// "tonight" by its service day (scripts/seed-tonight-e2e.ts), so a club left with a shifted day end
// would strand the next spec's rows.
//
// A venue's settings are written by Settings' own path in the app; a fixture in an `e2e` folder is
// where a test sets them up, as reservations-state.ts does. Refuses a database not on this machine.
import { DEFAULT_ORDERING_SETTINGS, serviceHoursProblem } from '@restro/core'
import pg from 'pg'

import { assertDevEnvironment } from '../scripts/lib/guard'
import { nightEndHours } from '../scripts/lib/night-end-clock'

const [state, restore] = process.argv.slice(2)
if (state !== 'set' && state !== 'clear') {
  console.error('night-end-hours <set|clear>')
  process.exit(1)
}
if (state === 'clear' && !restore) {
  console.error('night-end-hours clear <service_day_ends_at>: the value set printed')
  process.exit(1)
}

const url = process.env.DATABASE_URL_OWNER
if (!url) throw new Error('night-end-hours needs DATABASE_URL_OWNER (see .env.example).')
assertDevEnvironment({ ...process.env, DATABASE_URL: url })
const owner = new pg.Pool({ connectionString: url, max: 1 })
try {
  const { rows } = await owner.query<{
    id: string
    timezone: string
    service_day_ends_at: string
  }>(`select id, timezone, service_day_ends_at from restro.venues where slug = 'tonight-club'`)
  const venue = rows[0]
  if (!venue)
    throw new Error('Run scripts/seed-tonight-e2e.ts seed first: there is no Tonight Club.')
  if (state === 'set') {
    const chosen = nightEndHours(new Date(), venue.timezone)
    const day = { opens: chosen.opens, lastOrders: chosen.lastOrders, closes: chosen.closes }
    const problem = serviceHoursProblem(day, chosen.dayEndsAt)
    if (problem !== null) throw new Error(`night-end-hours: ${problem}`)
    const ordering = {
      ...DEFAULT_ORDERING_SETTINGS,
      serviceHours: { mon: day, tue: day, wed: day, thu: day, fri: day, sat: day, sun: day },
    }
    await owner.query(
      `update restro.venues
         set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{ordering}', $2::jsonb),
             service_day_ends_at = $3
       where id = $1`,
      [venue.id, JSON.stringify(ordering), chosen.dayEndsAt],
    )
    console.log(
      JSON.stringify({
        closes: chosen.closes,
        dayEndsAt: chosen.dayEndsAt,
        was: venue.service_day_ends_at,
      }),
    )
  } else {
    await owner.query(
      `update restro.venues
         set settings = settings - 'ordering', service_day_ends_at = $2
       where id = $1`,
      [venue.id, restore],
    )
  }
} finally {
  await owner.end()
}
