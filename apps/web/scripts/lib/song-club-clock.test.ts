import { hoursConfigured, type ServiceClock, serviceDate, serviceNightAt } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { SONG_CLUB_SERVICE_HOURS, songClubDayEndsAt } from './song-club-clock'

// The song browser tests need two things of their clubs' clock, whatever hour the runner starts at
// (#1324): the worker never finds the automatic stop due, and the night the fixtures write stays
// tonight until the run is over. Both are questions about the server's clock, so they are settled
// here under a frozen one. "Due" is `song-door-tick`'s own rule (apps/worker/src/jobs/song-door.ts),
// asked of core's functions: the venue has hours, tonight has a closing time, and now is within
// `auto_stop_minutes` of it.

const SOFIA = 'Europe/Sofia'
const MINUTE = 60_000
const MINUTES_IN_A_DAY = 24 * 60
/**
 * How long after a seeding the tests that use it may still be running. Set far above what CI needs
 * (the longest shard ran all its browser tests in under 16 minutes, run 51498211102). The clock
 * gives 180 minutes.
 */
const RUN_MINUTES = 120
/** The song settings' default, and neither fixture writes another. */
const AUTO_STOP_MINUTES = 30

/** A winter day (Sofia at UTC+2) and a summer one (UTC+3). */
const DAYS = ['2026-12-11T00:00:00Z', '2027-06-11T00:00:00Z']

describe.each(DAYS)('the song clubs’ clock, seeded on %s', (midnight) => {
  // Every quarter of an hour, half a minute in: every hour of the day and both sides of it.
  const seedings = Array.from(
    { length: MINUTES_IN_A_DAY / 15 },
    (_, quarter) => new Date(Date.parse(midnight) + quarter * 15 * MINUTE + MINUTE / 2),
  )
  const during = (seeded: Date) =>
    Array.from(
      { length: RUN_MINUTES + 1 },
      (_, minute) => new Date(seeded.getTime() + minute * MINUTE),
    )

  it('never makes the automatic stop due during a run', () => {
    const due = seedings.flatMap((seeded) => {
      const clock: ServiceClock = {
        timeZone: SOFIA,
        dayEndsAt: songClubDayEndsAt(seeded, SOFIA),
        hours: SONG_CLUB_SERVICE_HOURS,
      }
      const late = during(seeded).find((now) => {
        if (!hoursConfigured(clock.hours)) return false
        const { closesAt } = serviceNightAt(now, clock)
        return closesAt !== null && now.getTime() >= closesAt.getTime() - AUTO_STOP_MINUTES * MINUTE
      })
      return late === undefined ? [] : [`seeded ${seeded.toISOString()}, due ${late.toISOString()}`]
    })
    expect(due).toEqual([])
  })

  it('never ends the service day during a run', () => {
    const ended = seedings.filter((seeded) => {
      const dayEndsAt = songClubDayEndsAt(seeded, SOFIA)
      const night = serviceDate(seeded, SOFIA, dayEndsAt)
      return during(seeded).some((now) => serviceDate(now, SOFIA, dayEndsAt) !== night)
    })
    expect(ended.map((seeded) => seeded.toISOString())).toEqual([])
  })
})
