// The nightly refresh of our own song rows (#522; D174, D173 point 3).
//
// The provider's policies cap stored data at thirty calendar days and then require it to be
// "delete[d] or refresh[ed]", with "reasonable efforts to ensure that their stored API Data is
// consistent with the current data" (API Services Developer Policies III.E.4.c to e, read through
// D173's research). So a row we keep must be asked about again before its thirty days are up, and
// a row we cannot refresh must go.
//
// This job does the first half. The second is the purge's (D174 point 4, D83: never from app
// code): a row the service no longer returns is simply not refreshed here, so its `refreshed_at`
// ages past the cap and `purgeCatalogue` drops it.
//
// Only rows something refers to are refreshed — a request at a venue, or a live cooldown. That is
// D174's whole shape: the table is a club's repertoire, not every speculative search, and the
// refresh is the cheap bucket (up to fifty ids for one unit of ten thousand, against a hundred
// searches a day), so what we spend here never takes a search from a guest.

import { JOB_NAMES } from '@restro/core'
import { recordSongs } from '@restro/core/service/song-catalogue'
import {
  authOrganization,
  type DbPool,
  songCooldowns,
  songRequests,
  songs,
  withSystem,
  withTenant,
} from '@restro/db'
import {
  DETAILS_REFS_PER_CALL,
  MUSIC_PROVIDER_KIND,
  MusicServiceError,
  refreshSongs,
} from '@restro/youtube'
import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm'
import { defineJob, type JobDefinition } from './types'

/**
 * When a row is asked about again: twenty-one days after it was last taken from the service. Nine
 * days of slack before the provider's thirty-day cap, so a night the worker is down, a day the
 * service refuses us and a retry the next night all fit inside the window and no row is ever kept
 * past the cap because a single run was missed.
 */
export const REFRESH_AFTER_DAYS = 21

/** How many rows one run looks at. A club's repertoire is small; this is a ceiling, not a target. */
export const ROWS_PER_RUN = 500

/** The environment variable that carries the platform's key, as the web app names it (D182). */
const MUSIC_KEY_VAR = 'MUSIC_SEARCH_API_KEY'

/** What one run did. */
export interface RefreshReport {
  /** How many rows were due and referred to by something. */
  readonly due: number
  /** How many the service answered for, and we wrote again. */
  readonly refreshed: number
  /** How many the service no longer returns: left for the purge, never deleted here. */
  readonly gone: number
}

/**
 * Refreshes the song rows something still refers to and whose `REFRESH_AFTER_DAYS` have passed.
 * Answers what it did; throws only on a database error, because a service that refuses us tonight
 * is answered by running again tomorrow, well inside the cap.
 */
export async function refreshDueSongs(
  deps: { readonly pool: DbPool; readonly apiKey: string },
  input: { readonly now: Date },
): Promise<RefreshReport> {
  const before = new Date(input.now.getTime() - REFRESH_AFTER_DAYS * 24 * 60 * 60 * 1_000)
  const dueRows = await withSystem(deps.pool, (tx) =>
    tx
      .select({ id: songs.id, providerRef: songs.providerRef })
      .from(songs)
      .where(and(eq(songs.providerKind, MUSIC_PROVIDER_KIND), lte(songs.refreshedAt, before)))
      .limit(ROWS_PER_RUN),
  )
  if (dueRows.length === 0) return { due: 0, refreshed: 0, gone: 0 }

  const referred = await referredSongIds(
    deps.pool,
    dueRows.map((row) => row.id),
  )
  const refs = dueRows.filter((row) => referred.has(row.id)).map((row) => row.providerRef)
  if (refs.length === 0) return { due: 0, refreshed: 0, gone: 0 }

  let refreshed = 0
  let gone = 0
  for (let at = 0; at < refs.length; at += DETAILS_REFS_PER_CALL) {
    const batch = refs.slice(at, at + DETAILS_REFS_PER_CALL)
    const answer = await refreshSongs({ refs: batch, apiKey: deps.apiKey })
    gone += answer.gone.length
    if (answer.songs.length === 0) continue
    await recordSongs(deps.pool, {
      providerKind: MUSIC_PROVIDER_KIND,
      reason: 'refreshed',
      actor: 'system',
      jobId: `song-refresh-${input.now.toISOString().slice(0, 10)}`,
      songs: answer.songs.map((song) => ({
        providerRef: song.providerRef,
        title: song.title,
        artist: song.artist,
        durationMs: song.durationMs > 0 ? song.durationMs : null,
        artworkUrl: song.artworkUrl,
      })),
    })
    refreshed += answer.songs.length
  }
  return { due: refs.length, refreshed, gone }
}

/**
 * Which of those song ids something still refers to (D174 point 1): a request at any venue, or a
 * live cooldown. The catalogue is platform-wide but its referrers are a venue's own rows, which
 * row-level security keeps inside their tenant, so this asks each organisation in its own
 * transaction and adds the answers up.
 */
export async function referredSongIds(
  pool: DbPool,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const referred = new Set<string>()
  if (ids.length === 0) return referred
  const organizations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  for (const { id: tenantId } of organizations) {
    await withTenant(pool, tenantId, async (tx) => {
      const requested = await tx
        .selectDistinct({ songId: songRequests.songId })
        .from(songRequests)
        .where(and(isNotNull(songRequests.songId), inArray(songRequests.songId, [...ids])))
      for (const row of requested) if (row.songId !== null) referred.add(row.songId)
      const cooling = await tx
        .selectDistinct({ songId: songCooldowns.songId })
        .from(songCooldowns)
        .where(inArray(songCooldowns.songId, [...ids]))
      for (const row of cooling) referred.add(row.songId)
    })
  }
  return referred
}

/**
 * `song-refresh`. Nightly, well away from a club's evening. Without a key it refreshes nothing and
 * says so once, as the other jobs that need a credential do: the catalogue then ages out through
 * the purge, which is the cautious direction (D174).
 */
export function createSongRefreshJob(options: { readonly apiKey: string | null }): JobDefinition {
  return defineJob({
    name: JOB_NAMES.songRefresh,
    // 05:10 Sofia: after the service day's 07:00 cannot still be running from last night, and
    // before the purge tick would look at the catalogue's thirty days.
    schedule: { cron: '10 5 * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 1,
        retryDelay: 15 * 60,
        expireInSeconds: 30 * 60,
        retentionSeconds: 24 * 60 * 60,
      },
    },
    async handler(_jobs, context) {
      const apiKey = options.apiKey
      if (apiKey === null) {
        context.log.warn(
          { variable: MUSIC_KEY_VAR },
          'song refresh: no music key is set, nothing refreshed',
        )
        return
      }
      try {
        const report = await refreshDueSongs({ pool: context.pool, apiKey }, { now: context.now() })
        if (report.due > 0) context.log.info(report, 'song refresh: rows taken from the service')
      } catch (error) {
        // A service that refuses us tonight is answered by tomorrow's run, inside the cap.
        const failure = error instanceof MusicServiceError ? error.failure : 'unknown'
        context.log.warn({ err: error, failure }, 'song refresh: the service did not answer')
      }
    },
  })
}

/** The platform's key as this process was started with it, or null; never logged (D182). */
export function musicKeyOf(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env[MUSIC_KEY_VAR]?.trim()
  return key === undefined || key === '' ? null : key
}

/** Whether this process has the key at all: what decides if the job is registered. */
export function hasMusicKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return musicKeyOf(env) !== null
}

/** `song-refresh` with the key this process was started with. */
export function songRefreshJob(env: NodeJS.ProcessEnv = process.env): JobDefinition {
  return createSongRefreshJob({ apiKey: musicKeyOf(env) })
}
