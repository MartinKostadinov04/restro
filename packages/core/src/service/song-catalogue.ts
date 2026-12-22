// @restro/core/service/song-catalogue: the one entry point that writes `songs` (D173; #522).
//
// The third kind of data rule 1 covers: an outside system's own objects, cached verbatim. Nothing
// here is a Restro judgement about a song — no popularity, no count, no venue's opinion; those
// live on the requests, which `applyService` writes on its own path (D173 point 7).
//
// Shaped on `notices.ts` next door: platform-wide on `withSystem` (no tenant, no venue, because a
// song is the same song at every venue), keyed by the provider's own id, carrying `source`,
// `actor` and `job` and no layer (rule 2), and nothing that `apply()` or `applyService()` owns.
// Only two callers may import it, which `song-catalogue-only-from-its-two-callers` pins in the
// shape of `notice-route-records-only` (D173 point 4): the web app's `src/server/songs/` (the song
// a guest chose) and the worker's nightly refresh.
//
// It takes every write to the table (D173 point 3): a song seen for the first time, and a later
// refresh of the same row. A first sight is an insert with `onConflictDoNothing`, so a repeat is a
// no-op and the search never has to ask first; a refresh takes the service's newer answer, because
// the provider's policies require stored data to be deleted or refreshed inside thirty calendar
// days (D174, D173's *Why*). It never deletes: expiry is the purge job's (D173 point 6, D83).

import { type DbPool, songs, withSystem } from '@restro/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { JobIdSchema } from './context'

/**
 * The provider's own id of a track, as `songs_provider_ref` allows it: the music service's ids may
 * start with `-` or `_` (#1232).
 */
const ProviderRefSchema = z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,254}$/)

/**
 * One track as the service answered it. Every field is the service's own: we store what it said
 * and nothing we worked out (D173 point 1). The checks here are the table's checks, restated at
 * the boundary so a malformed answer is a thrown error and not a constraint violation.
 */
const SongSchema = z.strictObject({
  providerRef: ProviderRefSchema,
  title: z.string().trim().min(1).max(300),
  artist: z.string().trim().min(1).max(300),
  albumTitle: z.string().trim().min(1).max(300).nullable().default(null),
  /** Milliseconds, as `songs_duration_ms` allows them; null where the service says nothing. */
  durationMs: z.number().int().min(1).max(86_400_000).nullable().default(null),
  artworkUrl: z
    .string()
    .regex(/^https:\/\/\S{3,2000}$/)
    .nullable()
    .default(null),
  previewUrl: z
    .string()
    .regex(/^https:\/\/\S{3,2000}$/)
    .nullable()
    .default(null),
  isrc: z
    .string()
    .regex(/^[A-Z]{2}[0-9A-Z]{3}[0-9]{7}$/)
    .nullable()
    .default(null),
  explicit: z.boolean().nullable().default(null),
})

const RecordInputSchema = z.strictObject({
  /** The music service, as its package names itself (`songs.provider_kind`). */
  providerKind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  /**
   * `seen`: a guest has chosen a track the service just answered with, so it is remembered for the
   * first time and a repeat changes nothing. `refreshed`: the nightly refresh asked the service
   * for a row we already hold, so its answer replaces what we stored (D174).
   */
  reason: z.enum(['seen', 'refreshed']),
  songs: z.array(SongSchema).min(1).max(50),
  /** The worker's job run, or the id the server made for the request (rule 2). */
  jobId: JobIdSchema,
  /** Who the write is for: a guest's choice, or the worker's refresh. */
  actor: z.enum(['guest', 'system']),
})

/** What the music search records: the service's own answer and where it came from. */
export type RecordSongsInput = z.input<typeof RecordInputSchema>

/** One song, with the id the rest of Restro uses for it. Never the provider's id outside here. */
export interface RecordedSong {
  readonly id: string
  readonly providerRef: string
}

/**
 * Stores the service's answer for each track and answers the rows' own ids, in the order asked
 * for. A track already known keeps its id (`seen`) or takes the newer answer (`refreshed`); a
 * track we have never held is remembered now. Throws on malformed input (a bug in the caller) or a
 * database error, which the caller turns into "the search is narrower tonight" rather than a row.
 *
 * The ids are what a song request carries (D173 point 7): the request itself is a separate write
 * on `applyService`'s path, and this function never writes one.
 */
export async function recordSongs(
  pool: DbPool,
  input: RecordSongsInput,
): Promise<readonly RecordedSong[]> {
  const { providerKind, reason, songs: answered, jobId, actor } = RecordInputSchema.parse(input)
  // One row per track of one service, so a provider ref repeated in one answer is one row.
  const byRef = new Map(answered.map((song) => [song.providerRef, song]))
  const values = [...byRef.values()].map((song) => ({
    id: newId('sg'),
    providerKind,
    providerRef: song.providerRef,
    title: song.title,
    artist: song.artist,
    albumTitle: song.albumTitle,
    durationMs: song.durationMs,
    artworkUrl: song.artworkUrl,
    previewUrl: song.previewUrl,
    isrc: song.isrc,
    explicit: song.explicit,
    source: 'provider' as const,
    actor,
    jobId,
  }))

  return withSystem(pool, async (tx) => {
    if (reason === 'refreshed') {
      // The service's newer answer replaces what we stored, and `refreshed_at` moves: the row has
      // just been checked against the service, which is what the thirty days count (D174).
      await tx
        .insert(songs)
        .values(values)
        .onConflictDoUpdate({
          target: [songs.providerKind, songs.providerRef],
          set: {
            title: sql`excluded.title`,
            artist: sql`excluded.artist`,
            albumTitle: sql`excluded.album_title`,
            durationMs: sql`excluded.duration_ms`,
            artworkUrl: sql`excluded.artwork_url`,
            previewUrl: sql`excluded.preview_url`,
            isrc: sql`excluded.isrc`,
            explicit: sql`excluded.explicit`,
            refreshedAt: new Date(),
            source: sql`excluded.source`,
            actor: sql`excluded.actor`,
            jobId: sql`excluded.job_id`,
          },
        })
    } else {
      await tx
        .insert(songs)
        .values(values)
        .onConflictDoNothing({ target: [songs.providerKind, songs.providerRef] })
    }
    // Read the ids back rather than from `returning`: `do nothing` returns no row for a track we
    // already held, and the caller needs its id just the same.
    const rows = await tx
      .select({ id: songs.id, providerRef: songs.providerRef })
      .from(songs)
      .where(
        and(eq(songs.providerKind, providerKind), inArray(songs.providerRef, [...byRef.keys()])),
      )
    const ids = new Map(rows.map((row) => [row.providerRef, row.id]))
    return answered
      .map((song) => {
        const id = ids.get(song.providerRef)
        return id === undefined ? null : { id, providerRef: song.providerRef }
      })
      .filter((song): song is RecordedSong => song !== null)
  })
}
