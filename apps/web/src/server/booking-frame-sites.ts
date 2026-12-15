// The club's own websites for the booking page's framing rule (#609, story 31). The proxy names them
// in `frame-ancestors` beside the page's own origin and the sites configuration names (#581). They
// come from the venue's published files, never the database (rule 4): the address
// `/book/<organisation>/<venue>[/<token>]` is followed through `o/<organisation>.json` (renames
// included, as the page itself follows them) to the venue's `b/<venue id>.json`, read from the
// local publish store or the CDN, as the table codes are (`getTokenSource`).
//
// What a venue names is kept for 30 seconds per address, the time the CDN keeps the booking file
// itself (`publishCacheControl`), so a guest's page costs no read of its own and a run of requests
// for addresses that lead nowhere costs one read each per half minute. Anything that fails (no
// file, a file that does not fit, the store or the CDN down) names no site: the page is then
// framed only where configuration allows, the cautious answer.
import { isOrganizationSlug, isVenueSlug } from '@restro/core'

import {
  type GuestAddress,
  GuestLoadError,
  type LoadDeps,
  loadBookingFile,
  resolveGuestAddress,
} from '@/guest/load'
import { logError } from './log'
import { getTokenSource, type TokenSource } from './publish/table-token'

/** How long the sites of one address are kept, in milliseconds (the booking file's own max-age). */
export const FRAME_SITES_TTL_MS = 30_000

/** The most addresses kept at once; the oldest goes first. */
const MAX_KEPT = 500

/** The base the loader joins paths to; the source below reads the path after it. */
const BASE = 'store:'

/**
 * The venue's address of a booking page's path, or null for any other path: two parts that can
 * be an organisation's and a venue's slug, and at most a guest's token after them.
 */
export function bookingAddressOf(pathname: string): GuestAddress | null {
  const parts = pathname.split('/')
  if (parts[0] !== '' || parts[1] !== 'book' || parts.length < 4 || parts.length > 5) return null
  const [organization, venue] = [parts[2], parts[3]]
  if (!isOrganizationSlug(organization) || !isVenueSlug(venue)) return null
  return { organization, venue }
}

/**
 * The guest loader over a publish source: a path it asks for is the store's, a missing file a 404.
 * Restro's notice page reads the venue's notice through it too (`legal-venue-notice.ts`, #1136).
 */
export function loaderOver(source: TokenSource): LoadDeps {
  return {
    base: BASE,
    fetch: async (url) => {
      const bytes = await source.get(url.slice(BASE.length + 1))
      return bytes === null
        ? new Response(null, { status: 404 })
        : new Response(new TextDecoder().decode(bytes), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
    },
  }
}

/** Reads the sites of one address from the published files; none when anything fails. */
async function readSites(
  address: GuestAddress,
  source: () => Promise<TokenSource | null>,
): Promise<readonly string[]> {
  try {
    const from = await source()
    if (from === null) return []
    const deps = loaderOver(from)
    const resolved = await resolveGuestAddress(deps, address)
    const file = await loadBookingFile(deps, resolved.index.venue_id)
    return file.websites ?? []
  } catch (error) {
    // An address that leads nowhere, or a venue not yet published, is no fault: only a failed read
    // is logged (the error's class, never the address).
    if (!(error instanceof GuestLoadError) || error.reason === 'failed') {
      logError('booking_frame_sites_unread', error)
    }
    return []
  }
}

/** What the sites of an address are made of while kept: the read, and when it was started. */
interface Kept {
  readonly at: number
  readonly sites: Promise<readonly string[]>
}

/** The club's own websites for a booking page's address; none for one that leads nowhere. */
export type FrameSitesReader = (address: GuestAddress) => Promise<readonly string[]>

/**
 * A reader that keeps each address's sites for `ttlMs`. Two requests for one address at once share
 * one read. `source` and `now` are the tests'.
 */
export function frameSitesReader({
  source = getTokenSource,
  now = Date.now,
  ttlMs = FRAME_SITES_TTL_MS,
}: {
  readonly source?: () => Promise<TokenSource | null>
  readonly now?: () => number
  readonly ttlMs?: number
} = {}): FrameSitesReader {
  const kept = new Map<string, Kept>()
  return (address) => {
    const key = `${address.organization}/${address.venue}`
    const at = now()
    const found = kept.get(key)
    if (found !== undefined && at - found.at < ttlMs) return found.sites
    kept.delete(key)
    if (kept.size >= MAX_KEPT) {
      const oldest = kept.keys().next().value
      if (oldest !== undefined) kept.delete(oldest)
    }
    const sites = readSites(address, source)
    kept.set(key, { at, sites })
    return sites
  }
}

/** The process's reader, made on first use. */
let processReader: FrameSitesReader | undefined

/** The club's own websites for a booking page's address, as this process reads them. */
export function venueFrameSites(address: GuestAddress): Promise<readonly string[]> {
  processReader ??= frameSitesReader()
  return processReader(address)
}
