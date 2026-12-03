// One recording's details, by the service's own id (#522).
//
// This is the second half of what the key is for, and it is deliberately separate from the search:
// the service prices the two calls out of different buckets — a search costs 100 units of the
// 10,000-unit day, the details of up to fifty ids cost 1
// (developers.google.com/youtube/v3/determine_quota_cost, read 2026-11-30). So the details call is
// not rationed by `budget.ts`: rationing it would make the scarce bucket's limit bite on a call
// that does not touch it.
//
// It is here, and not in `src/server/songs/`, because every call to the provider lives in this
// folder with the key (D182 points 1 and 5), and `music-only-from-web-music-and-worker` pins that.

import { type FoundSong, MUSIC_PROVIDER_KIND, refreshSongs } from '@restro/youtube'

import { musicKey } from './env'

export { MUSIC_PROVIDER_KIND }

/**
 * The service's own details for one recording, or null when it has no key, no answer or nothing to
 * say about that id. Never throws for anything the service does: the caller turns a null into "we
 * could not take that song just now", which is a refusal and not an error page.
 *
 * No country is passed: this is asked because a guest has chosen the song, and a block somewhere
 * else in the world is not a reason to forget it (D174 point 1).
 */
export async function songDetails(providerRef: string): Promise<FoundSong | null> {
  const key = musicKey()
  if (key === null) return null
  try {
    const answer = await refreshSongs({ refs: [providerRef], apiKey: key })
    return answer.songs[0] ?? null
  } catch {
    return null
  }
}
