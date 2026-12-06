// A venue's share of the platform's daily music-search ration, from the web app's side (#963).
//
// The counting itself is `spendVenueSearchShare` in `@restro/core/service`, which is where a write
// to a tenant table belongs (rule 1). It is called from here rather than from
// `apps/web/src/music/`, because the service write path is reached from the app's server code
// (`core-service-only-from-service-callers`) and the music folder is the one that holds the
// provider's key (D182), not service code. This file is the whole of that seam: it works the
// service's quota day out, reads how many venues are spending that day off the platform's own row
// and turns it into this venue's cap, and answers in the shape the search's `spend` callback
// already speaks.

import { spendVenueSearchShare, type VenueSearchShare } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { quotaDate, searchCapFor, venuesSpendingDay } from '@/music/budget'

/**
 * Counts one search against this venue's share of the service's quota day, before any unit of the
 * platform's ration is taken. `ok` false means this venue has had its share of the day: its guests
 * get the narrower search D174 describes while other venues still have units.
 *
 * The cap is read first and in a read of its own, off the platform's `music_searches` row: how many
 * venues have spent anything on this quota day decides whether this venue is held to its share or
 * may have the whole ration, and that fact is the platform's, not this tenant's (`music-share.ts`
 * says why it cannot be counted over the venue rows). Two venues whose first search of a day lands
 * in the same instant can both read the day as theirs alone; each is then on its first unit, which
 * any cap allows, and the count they raise holds them both to their share from the next search on.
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
  const venues = await venuesSpendingDay(pool, {
    now: input.now,
    providerKind: input.providerKind,
  })
  return spendVenueSearchShare(pool, {
    tenantId: input.tenantId,
    venueId: input.venueId,
    providerKind: input.providerKind,
    quotaDate: quotaDate(input.now),
    cap: searchCapFor(venues),
    now: input.now,
    jobId: input.jobId,
  })
}
