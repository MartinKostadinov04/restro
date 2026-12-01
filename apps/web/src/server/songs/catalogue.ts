// The song a guest has chosen, remembered (#522; D173, D174).
//
// This is the one place in the web app that writes `songs`, and it writes through D173's single
// entry point (`@restro/core/service/song-catalogue`), which the dependency-cruiser rule
// `song-catalogue-only-from-its-two-callers` pins to this folder and to the worker's refresh job.
// A search writes nothing (D174): a row exists because a guest asked for the song, which is what
// makes the table a club's repertoire rather than every speculative search.
//
// A song we already hold needs no call at all — which is what keeps "with the ration spent a guest
// can still request any song already in our table" true even if the service is unreachable.

import { recordSongs } from '@restro/core/service/song-catalogue'
import { type DbPool, songs, withSystem } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { MUSIC_PROVIDER_KIND, songDetails } from '../../music/details'

/** What the caller gets: our own id for the song, or why there is none. */
export type ChosenSong =
  | { readonly ok: true; readonly songId: string; readonly known: boolean }
  | { readonly ok: false; readonly refusal: 'unknown_song' }

/**
 * Our own id for the recording a guest chose, remembering it first if we do not hold it yet. The
 * id is what the song request carries (D173 point 7); this function never writes a request.
 *
 * `known` says whether we already held the row, which the caller may log: it is the measure of how
 * much of a club's repertoire we have, and the reason the ration lasts.
 */
export async function rememberChosenSong(
  pool: DbPool,
  input: { readonly providerRef: string; readonly jobId: string },
): Promise<ChosenSong> {
  const held = await heldSongId(pool, input.providerRef)
  if (held !== null) return { ok: true, songId: held, known: true }

  const found = await songDetails(input.providerRef)
  if (found === null) return { ok: false, refusal: 'unknown_song' }
  const [recorded] = await recordSongs(pool, {
    providerKind: MUSIC_PROVIDER_KIND,
    reason: 'seen',
    actor: 'guest',
    jobId: input.jobId,
    songs: [
      {
        providerRef: found.providerRef,
        title: found.title,
        artist: found.artist,
        durationMs: found.durationMs > 0 ? found.durationMs : null,
        artworkUrl: found.artworkUrl,
      },
    ],
  })
  if (recorded === undefined) return { ok: false, refusal: 'unknown_song' }
  return { ok: true, songId: recorded.id, known: false }
}

/** The id of the row we already hold for this recording, or null. */
async function heldSongId(pool: DbPool, providerRef: string): Promise<string | null> {
  return withSystem(pool, async (tx) => {
    const [row] = await tx
      .select({ id: songs.id })
      .from(songs)
      .where(and(eq(songs.providerKind, MUSIC_PROVIDER_KIND), eq(songs.providerRef, providerRef)))
    return row?.id ?? null
  })
}
