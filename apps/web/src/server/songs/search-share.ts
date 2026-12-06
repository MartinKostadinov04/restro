// A venue's share of the platform's daily music-search ration, from the web app's side (#963).
//
// The counting itself is `spendVenueSearchShare` in `@restro/core/service`, which is where a write
// to a tenant table belongs (rule 1). It is called from here rather than from
// `apps/web/src/music/`, because the service write path is reached from the app's server code
// (`core-service-only-from-service-callers`) and the music folder is the one that holds the
// provider's key (D182), not service code. This file is the whole of that seam: it works the
// service's quota day out, hands over the share and the ration from `budget.ts`, and answers in the
// shape the search's `spend` callback already speaks.

import { spendVenueSearchShare, type VenueSearchShare } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { DAILY_SEARCH_RATION, quotaDate, VENUE_SEARCH_SHARE } from '@/music/budget'

/**
 * Counts one search against this venue's share of the service's quota day, before any unit of the
 * platform's ration is taken. `ok` false means this venue has had its share of the day: its guests
 * get the narrower search D174 describes while other venues still have units.
 */
export async function spendSearchShare(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly providerKind: string
    readonly now: Date
    /** The id the server made for this web request (rule 2). */
    readonly jobId: string
  },
): Promise<VenueSearchShare> {
  return spendVenueSearchShare(pool, {
    tenantId: input.tenantId,
    venueId: input.venueId,
    providerKind: input.providerKind,
    quotaDate: quotaDate(input.now),
    share: VENUE_SEARCH_SHARE,
    ration: DAILY_SEARCH_RATION,
    now: input.now,
    jobId: input.jobId,
  })
}
