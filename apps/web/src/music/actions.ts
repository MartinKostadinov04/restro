'use server'

// The one way in from a guest's phone (D182 point 1): a server action. The browser never calls the
// provider and never sees the key.
//
// The action is gated before a unit of the platform's ration can be spent, because the ration is
// one key's for every venue: a guest may search only at a venue that runs song requests
// (`song_settings.requests_on`, D171) and only while the DJ's door is open (`song_nights`, D168).
// The venue is the one the guest's page is of (its address's own ids, as the booking page's are);
// a request carries no table (D170), and nothing here stores one.
//
// Beyond the gates, three limits stand between one phone and the platform's day (#963), in the
// order they are reached — this network's brake (`limits.ts`), this venue's share of the quota day
// (`search-share.ts`), and the platform's ration (`budget.ts`). They do different jobs: only the
// share bounds what one room can take of everybody's day; the network brake is there for
// machine-speed traffic. None of them refuses a guest: each narrows the search to the songs our own
// table holds, with the words D174 promises, and the answer says which limit applied so the screen
// can pick between the line that holds for the night and the one that holds for now.

import { randomUUID } from 'node:crypto'
import { idSchema } from '@restro/core'
import { songNights, songSettings, venues, withTenant } from '@restro/db'
import { MUSIC_PROVIDER_KIND, searchMusic } from '@restro/youtube'
import { and, eq, isNull } from 'drizzle-orm'
import { headers } from 'next/headers'
import { z } from 'zod'
import { action } from '../server/action'
import { getPool } from '../server/db'
import { logInfo, logWarn } from '../server/log'
import { spendSearchShare } from '../server/songs/search-share'

import { searchesSpent, spendOneSearch, WARN_AT_SPENT } from './budget'
import { musicKey } from './env'
import { searchAllowed } from './limits'
import {
  catalogueMatches,
  LONGEST_QUERY,
  type SongSearchAnswer,
  type SpendState,
  searchSongs,
} from './search'

const InputSchema = z.strictObject({
  /** The venue the page is of: the ids its own address resolved to (D170: no table). */
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  query: z.string().min(1).max(LONGEST_QUERY),
  /** The guest asked for a wider search than our own rows gave him. */
  wider: z.boolean().optional(),
})

/** What the screen is told when the venue is not taking requests at all. */
export type SongSearchRefusal = 'not_open'

/**
 * The songs a guest may ask for. Answers a refusal rather than an empty list when the venue is not
 * taking requests, so the screen can tell the two apart.
 */
export const searchSongsAction = action(
  { public: 'A guest asks for songs from their phone, without an account.' },
  async (
    input: unknown,
  ): Promise<
    { ok: true; answer: SongSearchAnswer } | { ok: false; refusal: SongSearchRefusal }
  > => {
    const parsed = InputSchema.safeParse(input)
    if (!parsed.success) return { ok: false, refusal: 'not_open' }
    const pool = getPool()
    const { organization, venue } = parsed.data
    if (!(await requestsOpen(pool, organization, venue))) {
      return { ok: false, refusal: 'not_open' }
    }

    const key = musicKey()
    const jobId = `music-search-${randomUUID()}`
    const now = new Date()
    // Counted before anything else and on the attempt, not the success (#963): the brake has to
    // count a search that goes on to fail, or machine-speed traffic that always fails costs nothing.
    const networkAllowed = searchAllowed(await headers(), venue)
    const answer = await searchSongs(
      {
        ourOwn: (query, limit) => catalogueMatches(pool, { query, limit }),
        // Three limits in order, cheapest and most local first, so the one above never pays for the
        // one below: this network's brake, then this venue's share of the day, then the platform's
        // ration. A venue past its share therefore costs the platform nothing.
        spend: async (): Promise<SpendState> => {
          if (!networkAllowed) {
            return { ok: false, spent: 0, ration: 0, why: 'too_many_searches' }
          }
          const share = await spendSearchShare(pool, {
            tenantId: organization,
            venueId: venue,
            providerKind: MUSIC_PROVIDER_KIND,
            now,
            jobId,
          })
          if (!share.ok) {
            logInfo('music_venue_share_spent', { venueId: venue, share: share.ration })
            return share
          }
          // The platform's own unit last, and told whether this was the venue's first of the day:
          // that is where the count of venues spending the day is kept, and the venue's share row is
          // what knows (it has just been created or incremented). The row the share writes and the
          // row the ration writes each have their one writer; this call is the only thing that knows
          // both and it writes neither.
          const state = await spendOneSearch(pool, {
            now,
            jobId,
            providerKind: MUSIC_PROVIDER_KIND,
            firstForVenue: share.created,
          })
          if (state.ok && state.spent >= WARN_AT_SPENT) {
            logWarn('music_ration_running_out', { spent: state.spent, ration: state.ration })
          }
          return state
        },
        service:
          key === null
            ? null
            : async (query) =>
                searchMusic({ query, apiKey: key, country: GUEST_COUNTRY, pageToken: null }),
        log: (level, fields, message) => {
          const safe = Object.fromEntries(
            Object.entries(fields).map(([name, value]) => [name, String(value)]),
          )
          if (level === 'warn') logWarn('music_search', { ...safe, message })
          else logInfo('music_search', { ...safe, message })
        },
      },
      { query: parsed.data.query, wider: parsed.data.wider },
    )
    if (answer.narrowed !== null) {
      const spent = await searchesSpent(pool, { now, providerKind: MUSIC_PROVIDER_KIND })
      logInfo('music_search_narrowed', { why: answer.narrowed, spent: spent.spent })
    }
    return { ok: true, answer }
  },
)

/**
 * The country a guest's results are filtered for: the pilot's own, and the only one release 1
 * knows. A recording blocked here is dropped from his list, because a guest cannot ask for a song
 * the DJ's own player would refuse to play.
 */
const GUEST_COUNTRY = 'BG'

/** True while the venue runs song requests and the DJ's door is open (D168, D171). */
async function requestsOpen(
  pool: ReturnType<typeof getPool>,
  tenantId: string,
  venueId: string,
): Promise<boolean> {
  return withTenant(pool, tenantId, async (tx) => {
    const [live] = await tx
      .select({ id: venues.id })
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt)))
    if (live === undefined) return false
    const [settings] = await tx
      .select({ on: songSettings.requestsOn })
      .from(songSettings)
      .where(and(eq(songSettings.tenantId, tenantId), eq(songSettings.venueId, venueId)))
    if (settings?.on !== true) return false
    const [night] = await tx
      .select({ open: songNights.requestsOpen })
      .from(songNights)
      .where(
        and(
          eq(songNights.tenantId, tenantId),
          eq(songNights.venueId, venueId),
          eq(songNights.requestsOpen, true),
        ),
      )
      .limit(1)
    return night?.open === true
  })
}
