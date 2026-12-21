// The venue's own privacy notice for Restro's notice page (#1136): `/legal/privacy?venue=<code>`
// shows one top line linking it. The address comes from the venue's published files, never the
// database (rule 4) and never the query: the query's value only picks which files are read, and is
// looked up only when it is a venue's public code (`loadVenueNoticeOfCode`): `v/<code>.json` for a
// published venue, then its `b/<venue id>.json`, read from the local publish store or the CDN, as
// the table codes are (`getTokenSource`). The page never draws the query's value itself.
//
// What a code leads to is kept for 30 seconds, the time the CDN keeps both files
// (`publishCacheControl`), so a run of requests for one code costs one read per half minute.
// Anything that fails (no file, a file that does not fit, the store or the CDN down) gives no
// notice: the page is then drawn as it is without a venue.
import { isPublicId } from '@restro/core'

import { loadVenueNoticeOfCode, type VenueNotice } from '@/guest/load'
import { loaderOver } from './booking-frame-sites'
import { logError } from './log'
import { getTokenSource, type TokenSource } from './publish/table-token'

/** How long one code's notice is kept, in milliseconds (the venue's files' own max-age). */
export const VENUE_NOTICE_TTL_MS = 30_000

/** The most codes kept at once; the oldest goes first. */
const MAX_KEPT = 500

/** Reads one code's notice from the published files; null when anything fails. */
async function readNotice(
  code: string,
  source: () => Promise<TokenSource | null>,
): Promise<VenueNotice | null> {
  try {
    const from = await source()
    if (from === null) return null
    return await loadVenueNoticeOfCode(loaderOver(from), code)
  } catch (error) {
    // Only a failed read is logged (the error's class, never the code).
    logError('legal_venue_notice_unread', error)
    return null
  }
}

/** What a code's notice is made of while kept: the read, and when it was started. */
interface Kept {
  readonly at: number
  readonly notice: Promise<VenueNotice | null>
}

/** The venue's notice for the query's value, or null for none. */
export type VenueNoticeReader = (venue: unknown) => Promise<VenueNotice | null>

/**
 * A reader that keeps each code's notice for `ttlMs`. A value that is not a public code is answered
 * null without a read and is never kept. Two requests for one code at once share one read.
 * `source` and `now` are the tests'.
 */
export function venueNoticeReader({
  source = getTokenSource,
  now = Date.now,
  ttlMs = VENUE_NOTICE_TTL_MS,
}: {
  readonly source?: () => Promise<TokenSource | null>
  readonly now?: () => number
  readonly ttlMs?: number
} = {}): VenueNoticeReader {
  const kept = new Map<string, Kept>()
  return (venue) => {
    if (!isPublicId(venue)) return Promise.resolve(null)
    const at = now()
    const found = kept.get(venue)
    if (found !== undefined && at - found.at < ttlMs) return found.notice
    kept.delete(venue)
    if (kept.size >= MAX_KEPT) {
      const oldest = kept.keys().next().value
      if (oldest !== undefined) kept.delete(oldest)
    }
    const notice = readNotice(venue, source)
    kept.set(venue, { at, notice })
    return notice
  }
}

/** The process's reader, made on first use. */
let processReader: VenueNoticeReader | undefined

/** The venue's own privacy notice for the value of `?venue=`, as this process reads it. */
export function venueNoticeOf(venue: unknown): Promise<VenueNotice | null> {
  processReader ??= venueNoticeReader()
  return processReader(venue)
}
