// The song door's own clock (#709; D168, D171).
//
//   song-door-tick  every minute: for each venue whose door to song requests is open tonight, once
//                   the venue's automatic stop has come (its closing hour, less the song settings'
//                   `auto_stop_minutes`, 30 by default), runs `songs.auto_stop` on that night.
//
// This is a different clock from `song-night-tick` (./song-nights.ts), which runs the ninety minutes
// and the night's sweep: that one asks "has a request's own time run out", this one asks "has the
// venue's night reached its stop". The two never share a pass.
//
// **Where the closing hour comes from.** The venue's service hours, `venues.settings.ordering`,
// the same hours that close the tables (./service-hours.ts), read through `serviceNightAt`: the
// venue's time zone and service day, never the server's clock. A venue with no hours, or a night
// whose weekday is closed, has no closing hour and the door is the DJ's alone. Nothing new is
// stored.
//
// **What this tick decides, and what the command does.** `songs.auto_stop` does no arithmetic; it
// writes the stop down (provenance: the worker, actor `system`, this tick's job id) and is silent on
// a door already closed. A night the stop closed once is never closed again: D168 makes the DJ's hand
// the stronger control, and a door he opened afterwards carries no `auto_stopped_at` (his opening
// clears it), so that mark alone cannot tell "never stopped" from "stopped and overruled". The Log
// can: the stop's own entry (`songs.door`, `byPerson: false`) stays. A night with one is left alone.

import { randomUUID } from 'node:crypto'

import {
  hoursConfigured,
  JOB_NAMES,
  readOrderingSettings,
  type ServiceClock,
  serviceNightAt,
} from '@restro/core'
import { applyService } from '@restro/core/service'
import {
  authOrganization,
  type DbPool,
  logEntries,
  songNights,
  songSettings,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'

import type { Logger } from '../logger'
import { throwIfAny } from './order-tidy'
import { defineJob, type JobDefinition } from './types'

/** The minutes before the planned end that the stop falls, when the venue has no song settings row. */
const DEFAULT_AUTO_STOP_MINUTES = 30
const MINUTE_MS = 60_000

/** One venue's song night whose automatic stop has come. */
export interface DueSongStop {
  readonly tenantId: string
  readonly venueId: string
  readonly serviceDate: string
}

/**
 * The venues' nights, in every organisation, whose door is open, whose automatic stop has come and
 * which no stop has closed before. An organisation whose listing throws is logged, added to
 * `failed` and skipped; the caller fails once the rest ran.
 */
export async function dueSongStops(
  pool: DbPool,
  now: Date,
  log: Pick<Logger, 'error'>,
  failed: unknown[] = [],
): Promise<DueSongStop[]> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const due: DueSongStop[] = []
  for (const organisation of organisations) {
    try {
      const found = await withTenant(pool, organisation.id, async (tx) => {
        const rows = await tx
          .select({
            venueId: venues.id,
            timeZone: venues.timezone,
            dayEndsAt: venues.serviceDayEndsAt,
            stored: venues.settings,
            autoStopMinutes: songSettings.autoStopMinutes,
          })
          .from(venues)
          .leftJoin(
            songSettings,
            and(eq(songSettings.venueId, venues.id), eq(songSettings.tenantId, venues.tenantId)),
          )
          .where(isNull(venues.archivedAt))
        const stops: DueSongStop[] = []
        for (const row of rows) {
          const hours = readOrderingSettings(row.stored).serviceHours
          if (!hoursConfigured(hours)) continue
          const clock: ServiceClock = { timeZone: row.timeZone, dayEndsAt: row.dayEndsAt, hours }
          const night = serviceNightAt(now, clock)
          if (night.closesAt === null) continue
          const minutes = row.autoStopMinutes ?? DEFAULT_AUTO_STOP_MINUTES
          if (now.getTime() < night.closesAt.getTime() - minutes * MINUTE_MS) continue
          const [open] = await tx
            .select({ serviceDate: songNights.serviceDate })
            .from(songNights)
            .where(
              and(
                eq(songNights.venueId, row.venueId),
                eq(songNights.serviceDate, night.serviceDate),
                eq(songNights.requestsOpen, true),
                isNull(songNights.autoStoppedAt),
              ),
            )
          if (open === undefined) continue
          const [stoppedBefore] = await tx
            .select({ seq: logEntries.seq })
            .from(logEntries)
            .where(
              and(
                eq(logEntries.venueId, row.venueId),
                eq(logEntries.serviceDate, night.serviceDate),
                eq(logEntries.kind, 'songs.door'),
                sql`${logEntries.details} ->> 'byPerson' = 'false'`,
              ),
            )
            .limit(1)
          if (stoppedBefore !== undefined) continue
          stops.push({
            tenantId: organisation.id,
            venueId: row.venueId,
            serviceDate: night.serviceDate,
          })
        }
        return stops
      })
      due.push(...found)
    } catch (error) {
      log.error({ tenantId: organisation.id, err: error }, 'the song doors could not be listed')
      failed.push(error)
    }
  }
  return due
}

/**
 * Closes the door of every night whose automatic stop has come. Answers how many doors it closed.
 * A night that throws is logged and skipped; the next tick tries again.
 */
export async function stopSongDoors(
  pool: DbPool,
  now: Date,
  log: Pick<Logger, 'warn' | 'error'>,
): Promise<number> {
  let stopped = 0
  const failed: unknown[] = []
  for (const night of await dueSongStops(pool, now, log, failed)) {
    try {
      const { result } = await applyService(
        pool,
        { type: 'songs.auto_stop', serviceDate: night.serviceDate },
        {
          tenantId: night.tenantId,
          venueId: night.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `song-door-${randomUUID()}`,
          now,
        },
      )
      if (result.status === 'accepted' && result.details.autoStopped === true) stopped += 1
    } catch (error) {
      log.warn(
        { venueId: night.venueId, serviceDate: night.serviceDate, err: error },
        'the automatic stop of a song night failed',
      )
    }
  }
  throwIfAny(failed, 'song doors')
  return stopped
}

/** `song-door-tick`. */
export const songDoorTick: JobDefinition = defineJob({
  name: JOB_NAMES.songDoorTick,
  schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
  options: {
    queue: {
      retryLimit: 0,
      expireInSeconds: 120,
      retentionSeconds: 10 * 60,
      deleteAfterSeconds: 60 * 60,
    },
  },
  async handler(_jobs, context) {
    const stopped = await stopSongDoors(context.pool, context.now(), context.log)
    if (stopped > 0) context.log.info({ stopped }, 'song doors closed at the automatic stop')
  },
})
