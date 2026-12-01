'use server'

// The one way in from a guest's phone (D182 point 1): a server action. The browser never calls the
// provider and never sees the key.
//
// The action is gated before a unit of the platform's ration can be spent, because the ration is
// one key's for every venue: a guest may search only at a venue that runs song requests
// (`song_settings.requests_on`, D171) and only while the DJ's door is open (`song_nights`, D168).
// The venue comes from the guest's own table code, the credential every guest call already carries
// (D121); the request itself will carry no table (D170), and nothing here stores one.

import { randomUUID } from 'node:crypto'
import { hashTableCode } from '@restro/core'
import { guestTableByCodeHash, songNights, songSettings, withTenant } from '@restro/db'
import { MUSIC_PROVIDER_KIND, searchMusic } from '@restro/youtube'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { getPool } from '../server/db'
import { logInfo, logWarn } from '../server/log'

import { searchesSpent, spendOneSearch, WARN_AT_SPENT } from './budget'
import { musicKey } from './env'
import { catalogueMatches, LONGEST_QUERY, type SongSearchAnswer, searchSongs } from './search'

const InputSchema = z.strictObject({
  /** The guest's table code, as it stands in his link; hashed here and never stored. */
  tableCode: z.string().min(1).max(200),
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
export async function searchSongsAction(
  input: unknown,
): Promise<{ ok: true; answer: SongSearchAnswer } | { ok: false; refusal: SongSearchRefusal }> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, refusal: 'not_open' }
  const pool = getPool()
  const target = await guestTableByCodeHash(pool, await hashTableCode(parsed.data.tableCode))
  if (target === null || target.state !== 'live') return { ok: false, refusal: 'not_open' }
  if (!(await requestsOpen(pool, target.tenantId, target.venueId))) {
    return { ok: false, refusal: 'not_open' }
  }

  const key = musicKey()
  const jobId = `music-search-${randomUUID()}`
  const now = new Date()
  const answer = await searchSongs(
    {
      ourOwn: (query, limit) => catalogueMatches(pool, { query, limit }),
      spend: async () => {
        const state = await spendOneSearch(pool, {
          now,
          jobId,
          providerKind: MUSIC_PROVIDER_KIND,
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
}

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
