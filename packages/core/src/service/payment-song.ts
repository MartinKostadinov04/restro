// The song request a song payment is of (#796, D163), as the money screens name it: the song's
// title and artist, never the guest's name and never a table (a song payment has neither). Read by
// left joins from a payment row: `songRequests` on `payments.song_request_id`, then `songs` on the
// request's song. A song's row may have expired (D174, the purge job's): the request is then named
// without its title.

import { payments, songRequests, songs } from '@restro/db'

/** The song request of a song payment. */
export interface PaymentSong {
  readonly songRequestId: string
  /** A free-standing greeting has no song (D169): it is named as a greeting. */
  readonly greeting: boolean
  /** Null for a greeting, and for a song whose row has expired. */
  readonly title: string | null
  readonly artist: string | null
}

/** The columns `songOf` reads; the query left-joins `songRequests` and `songs`. */
export const songColumns = {
  songRequestId: payments.songRequestId,
  songKind: songRequests.kind,
  songTitle: songs.title,
  songArtist: songs.artist,
}

/** The song request of a payment row read with `songColumns`; null for any other payment. */
export function songOf(row: {
  readonly songRequestId: string | null
  readonly songKind: string | null
  readonly songTitle: string | null
  readonly songArtist: string | null
}): PaymentSong | null {
  if (row.songRequestId === null) return null
  return {
    songRequestId: row.songRequestId,
    greeting: row.songKind === 'greeting',
    title: row.songTitle,
    artist: row.songArtist,
  }
}
