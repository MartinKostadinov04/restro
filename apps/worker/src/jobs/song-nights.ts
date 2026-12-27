// The song night's own clock (#523; D163, decision log rows 1.13 and 1.22).
//
//   song-night-tick  every minute: for each venue that has a request whose release time has run
//                    out, runs `songs.release_expired` (the ninety minutes: "nobody waits all
//                    night on a request that will not arrive"); then, for each night whose service
//                    day has passed and which was never swept, runs `song_night.sweep` (row 1.13:
//                    whatever is still held when the music stops is let go)
//
// Both commands are a release and never a refund (row 1.18): nothing was taken from the guest, so
// there is nothing to give back. Neither of them talks to the provider — they settle the request
// and owe the worker a step for each payment still open (`owePaymentStep`), which this tick sends
// as `payment-prepare` in the command's own transaction (`queueOwedJobs`); the hold is let go
// there (./song-holds.ts), and the recovery job is the backstop if a job is ever lost.
//
// Each pass runs whatever the other did, and a venue or night that fails is logged and skipped, so
// one venue never holds up the rest; the tick fails after both passes have run, so the queue's
// record still shows it. Both commands change nothing when nothing is due, so a run that races the
// DJ's own mark, or another run, is harmless.

import { randomUUID } from 'node:crypto'

import {
  JOB_NAMES,
  prepareJob,
  serviceDate as serviceDateOf,
  type TenantId,
  type VenueId,
} from '@restro/core'
import { applyService, type ServiceOptions } from '@restro/core/service'
import { authOrganization, type DbPool, withSystem, withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'

import type { Logger } from '../logger'
import { queueOwedJobs } from './guest-email'
import { throwIfAny } from './order-tidy'
import { defineJob, type JobDefinition, type JobQueue } from './types'

/** One venue's song night the tick has something to do on. */
export interface DueSongNight {
  readonly tenantId: string
  readonly venueId: string
  readonly serviceDate: string
}

/**
 * The nights holding a request whose release time has run out, in every organisation. Asked of the
 * requests rather than the nights, so the scan is bounded by what is actually due: a request that
 * was marked carries no `release_by`, and a settled one is never here. An organisation whose
 * listing throws is logged, added to `failed` and skipped; the caller fails once the rest ran.
 */
export async function expiredSongNights(
  pool: DbPool,
  log: Pick<Logger, 'error'>,
  failed: unknown[] = [],
): Promise<DueSongNight[]> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const due: DueSongNight[] = []
  for (const organisation of organisations) {
    try {
      const rows = await withTenant(pool, organisation.id, (tx) =>
        tx.execute<{ venue_id: string; service_date: string }>(sql`
          select distinct venue_id, service_date::text as service_date
            from restro.song_requests
           where settled_at is null and release_by is not null and release_by <= now()
           order by venue_id, service_date`),
      )
      for (const row of rows.rows) {
        due.push({
          tenantId: organisation.id,
          venueId: row.venue_id,
          serviceDate: row.service_date,
        })
      }
    } catch (error) {
      log.error(
        { tenantId: organisation.id, err: error },
        'the expired song requests could not be listed',
      )
      failed.push(error)
    }
  }
  return due
}

/**
 * The nights whose service day has passed and which the end never swept, in every organisation,
 * oldest first per venue. A venue's day ends at its own hour in its own time zone (D111), so the
 * date each venue is "on" is read from the venue's row, exactly as the service-day tick does.
 */
export async function unsweptSongNights(
  pool: DbPool,
  now: Date,
  log: Pick<Logger, 'error'>,
  failed: unknown[] = [],
): Promise<DueSongNight[]> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const due: DueSongNight[] = []
  for (const organisation of organisations) {
    try {
      const rows = await withTenant(pool, organisation.id, (tx) =>
        tx.execute<{
          venue_id: string
          service_date: string
          timezone: string
          day_ends_at: string
        }>(sql`
          select night.venue_id,
                 night.service_date::text as service_date,
                 venue.timezone,
                 venue.service_day_ends_at::text as day_ends_at
            from restro.song_nights night
            join restro.venues venue on venue.id = night.venue_id
           where night.swept_at is null
           order by night.venue_id, night.service_date`),
      )
      for (const row of rows.rows) {
        const today = serviceDateOf(now, row.timezone, row.day_ends_at)
        if (row.service_date >= today) continue
        due.push({
          tenantId: organisation.id,
          venueId: row.venue_id,
          serviceDate: row.service_date,
        })
      }
    } catch (error) {
      log.error(
        { tenantId: organisation.id, err: error },
        'the unswept song nights could not be listed',
      )
      failed.push(error)
    }
  }
  return due
}

/**
 * What a worker's command that changes the song queue owes: the payment steps and emails of
 * `queueOwedJobs`, and the room's song queue file (#525), rewritten in the command's own
 * transaction. The night's release and sweep take requests out of the queue the phones read, and so
 * does a hold let go; a hold that stands is what puts a paid song in it (D207, `songHoldKit` in
 * ./payments.ts). The engine asks for these only of a command it accepted.
 */
export function queueSongQueueJobs(
  queue: JobQueue,
  venue: Pick<DueSongNight, 'tenantId' | 'venueId'>,
): NonNullable<ServiceOptions['queueJobs']> {
  const owedJobs = queueOwedJobs(queue)
  return async (result, db, owed) => {
    await owedJobs(result, db, owed)
    // A payment that could not be ended moved nothing (`payment.not_ended`, #1290).
    if (result.details?.notEnded !== undefined) return
    const file = prepareJob(JOB_NAMES.publishSongQueue, {
      tenantId: venue.tenantId as TenantId,
      venueId: venue.venueId as VenueId,
    })
    await queue.send(JOB_NAMES.publishSongQueue, file.data, {
      singletonKey: file.singletonKey,
      group: file.group,
      startAfter: file.startAfter,
      db,
    })
  }
}

/** Runs one of the two night commands on one venue's night; answers whether it changed anything. */
async function applyNight(
  pool: DbPool,
  night: DueSongNight,
  command: {
    readonly type: 'songs.release_expired' | 'song_night.sweep'
    readonly serviceDate: string
  },
  now: Date,
  queue: JobQueue | undefined,
  detail: 'released' | 'swept',
): Promise<number> {
  const { result } = await applyService(
    pool,
    command,
    {
      tenantId: night.tenantId,
      venueId: night.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `song-night-${randomUUID()}`,
      now,
    },
    // The releases the command owes ride in its own transaction, so a settled request never ends up
    // with its hold left at the provider because the job was sent and the transaction rolled back.
    queue === undefined ? {} : { queueJobs: queueSongQueueJobs(queue, night) },
  )
  if (result.status !== 'accepted') return 0
  return Number(result.details[detail] ?? 0)
}

/**
 * The ninety minutes (row 1.22): every request whose release time has run out, whatever the DJ is
 * doing. Answers how many requests were released. A night that throws is logged and skipped.
 */
export async function releaseExpiredSongs(
  pool: DbPool,
  now: Date,
  log: Pick<Logger, 'warn' | 'error'>,
  queue?: JobQueue,
): Promise<number> {
  let released = 0
  const failed: unknown[] = []
  for (const night of await expiredSongNights(pool, log, failed)) {
    try {
      released += await applyNight(
        pool,
        night,
        { type: 'songs.release_expired', serviceDate: night.serviceDate },
        now,
        queue,
        'released',
      )
    } catch (error) {
      log.warn(
        { venueId: night.venueId, serviceDate: night.serviceDate, err: error },
        'the expired song requests of a night could not be released',
      )
    }
  }
  throwIfAny(failed, 'expired song requests')
  return released
}

/**
 * The night's end (row 1.13): whatever is still held when the music stops. Answers how many
 * requests the sweeps let go. A night that throws is logged and skipped; the next tick tries again.
 */
export async function sweepPassedSongNights(
  pool: DbPool,
  now: Date,
  log: Pick<Logger, 'warn' | 'error'>,
  queue?: JobQueue,
): Promise<number> {
  let swept = 0
  const failed: unknown[] = []
  for (const night of await unsweptSongNights(pool, now, log, failed)) {
    try {
      swept += await applyNight(
        pool,
        night,
        { type: 'song_night.sweep', serviceDate: night.serviceDate },
        now,
        queue,
        'swept',
      )
    } catch (error) {
      log.warn(
        { venueId: night.venueId, serviceDate: night.serviceDate, err: error },
        'a song night could not be swept',
      )
    }
  }
  throwIfAny(failed, 'unswept song nights')
  return swept
}

/** `song-night-tick`. */
export const songNightTick: JobDefinition = defineJob({
  name: JOB_NAMES.songNightTick,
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
    const now = context.now()
    const failed: { readonly pass: string; readonly error: unknown }[] = []
    const pass = async (name: string, run: () => Promise<void>) => {
      try {
        await run()
      } catch (error) {
        context.log.error({ pass: name, err: error }, 'a song-night pass failed')
        failed.push({ pass: name, error })
      }
    }
    await pass('release', async () => {
      const released = await releaseExpiredSongs(context.pool, now, context.log, context.queue)
      if (released > 0) context.log.info({ released }, 'song requests released on time')
    })
    await pass('sweep', async () => {
      const swept = await sweepPassedSongNights(context.pool, now, context.log, context.queue)
      if (swept > 0) context.log.info({ swept }, 'song requests swept at the night’s end')
    })
    if (failed.length > 0) {
      throw new AggregateError(
        failed.map((each) => each.error),
        `song-night-tick: ${failed.map((each) => each.pass).join(', ')} failed`,
      )
    }
  },
})
