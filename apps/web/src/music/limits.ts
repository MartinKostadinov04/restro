// What one **network** may search for in the window (#963), the brake every other guest endpoint
// already has (`apps/web/src/server/songs/guest-api.ts`). The search was the one guest action with
// none, and it is the one that costs money and is shared by every venue.
//
// **It is not what protects the ration.** At this budget a venue's share of the day
// (`VENUE_SEARCH_SHARE`) is long gone before the network is anywhere near blocked; the share is the
// ration's only real protection. What this brake is for is machine-speed traffic: the catalogue
// read behind every search and the provider beyond it.
//
// **Why the number is as high as it is.** `networkOf` returns the whole IPv4 address, and a club's
// wi-fi puts every guest's phone behind one public address — so one "network" here is in practice a
// venue's whole room, never one guest. A budget sized near a single visit's handful of calls would
// block the entire club within a minute of a busy night. That is why #962 sized the song endpoints
// at 3,000 writes and 40,000 reads, and why this one matches the writes. Read #962's reasoning
// before lowering it.
//
// A blocked network is not refused outright: it keeps the songs our own table holds, with the
// narrower-search line D174 describes, so a room behind a busy address can still find and ask for
// what the club has already played. Only the provider is held back.

import { clientAddressFrom } from '../server/env'
import { clientNetwork } from '../server/guard/bad-codes'
import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from '../server/guard/network-volume'
import { logInfo } from '../server/log'

/**
 * How many searches one network may make in the window; the same number as `SONG_ASK_LIMITS`, for
 * the reason above. The window, the block and how many networks are remembered are `VOLUME_WINDOW`,
 * shared with the other guest budgets. Exported so the test drives the figure that actually runs.
 */
export const SONG_SEARCH_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 3_000 }

/** The process's search counters, one entry per network. */
export const songSearches = new VolumeLimiter(SONG_SEARCH_LIMITS)

/**
 * Counts this request's search against its network and says whether the provider may be asked.
 *
 * **The attempt is counted, not the success,** as a unit of the ration is: a search that goes on to
 * fail has already cost the catalogue read and, had it got that far, the provider's call. The
 * venue is logged when a network crosses the budget, so a room that has gone quiet can be found; a
 * guest's address is not logged, here or anywhere.
 */
export function searchAllowed(
  headers: Headers,
  venueId: string,
  limiter: VolumeLimiter = songSearches,
): boolean {
  const { verdict, blockedNow } = limiter.record(clientNetwork(headers, clientAddressFrom()))
  if (blockedNow) logInfo('music_search_limit_reached', { venueId })
  return verdict.kind !== 'blocked'
}
