// A venue's share of the platform's daily music-search ration (#963; D182).
//
// The ration is the whole platform's: one key, about ninety wider searches a day, counted in
// `apps/web/src/music/budget.ts`. Before #963 nothing stood between one room and all of it, so a
// single venue's guests — or one script on their wi-fi — could end the wider search for every other
// club until the service's quota day turned. This is what bounds that: **a venue spends its own
// share first, and only then the platform's.**
//
// Three things shape it.
//
//   1. **A cap this function is told, not one it works out.** A venue is held to its share of the
//      ration, except while it is the only venue that has spent anything on that quota day, when it
//      may spend the whole ration: a flat share would leave most of a paid-for day unused while one
//      club is live, which is the opposite of the point. Which of the two applies is the caller's
//      to decide, because "the only venue spending the day" is a fact about the whole platform and
//      these rows are one tenant's: a count over them inside one tenant's row-level security would
//      see only that tenant's venues, and with every club its own organisation every venue would
//      read itself as alone and take the whole ration — the share would protect nothing in exactly
//      the case it exists for. The platform's own row carries the count instead
//      (`music_searches.venues_spent`), which is exact in every tenant scope, and the caller reads
//      it and hands the cap down. Nothing here reads across tenants.
//   2. **Counted before the call, never given back,** exactly as the platform's own row is: the
//      service charges a unit for an invalid request too, so a rollback would let a broken night
//      spend the day twice over. A venue inside its share that then finds the platform's ration
//      gone has spent a share unit for nothing. Accepted: it only ever makes us more cautious.
//   3. **The quota day is the service's, not ours.** The caller works it out in the service's own
//      zone (`quotaDate`) and hands it over; nothing here knows about a venue's time zone or its
//      service day (D45 is a night of service; this is someone else's quota).
//
// The answer says whether this call is what created the venue's row for the quota day, because that
// is the moment — once per venue per day, decided by the same upsert that counts the unit — at
// which the platform's `venues_spent` is incremented. The caller does that increment, on the row it
// owns; nothing here writes the platform's row, and nothing there writes this one.

import { type DbPool, musicVenueSearches } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, eq, sql } from 'drizzle-orm'

/** What a venue's share looks like after an attempt to spend one unit of it. */
export interface VenueSearchShare {
  /** True when the venue may go on to the platform's ration: by then its own unit is counted. */
  readonly ok: boolean
  /** How many units of the quota day this venue has spent, after this attempt. */
  readonly spent: number
  /** What this venue was allowed on this quota day: the cap it was given. */
  readonly ration: number
  /**
   * True when this call created the venue's row for the quota day, which is to say this was its
   * first unit of the day and it is a venue the platform's `venues_spent` has not counted yet.
   */
  readonly created: boolean
}

/** What spending one unit of a venue's share needs. */
export interface SpendVenueSearchShareInput {
  readonly tenantId: string
  readonly venueId: string
  /** The music service, as its package names itself. */
  readonly providerKind: string
  /** The service's own quota day, `YYYY-MM-DD` (the caller's `quotaDate`). */
  readonly quotaDate: string
  /**
   * The most this venue may spend of this quota day: its share, or the platform's whole ration
   * while it is the only venue spending the day. The caller decides which (see above).
   */
  readonly cap: number
  readonly now: Date
  /** The id the server made for this web request (rule 2). */
  readonly jobId: string
}

/**
 * Counts one unit of this venue's share of the quota day and answers whether the call may go ahead.
 *
 * One upsert, with the cap inside its own `where`, so two guests at the same venue cannot both take
 * its last unit: the row is locked by the upsert and the count is never read and then written.
 */
export async function spendVenueSearchShare(
  pool: DbPool,
  input: SpendVenueSearchShareInput,
): Promise<VenueSearchShare> {
  return withTenantWrite(pool, input.tenantId, async (tx): Promise<VenueSearchShare> => {
    const [row] = await tx
      .insert(musicVenueSearches)
      .values({
        tenantId: input.tenantId,
        venueId: input.venueId,
        providerKind: input.providerKind,
        quotaDate: input.quotaDate,
        spent: 1,
        firstSpentAt: input.now,
        lastSpentAt: input.now,
        source: 'guest',
        actor: 'guest',
        jobId: input.jobId,
      })
      .onConflictDoUpdate({
        target: [
          musicVenueSearches.tenantId,
          musicVenueSearches.providerKind,
          musicVenueSearches.quotaDate,
          musicVenueSearches.venueId,
        ],
        set: { spent: sql`${musicVenueSearches.spent} + 1`, lastSpentAt: input.now },
        // The cap, inside the statement: a venue already at it updates nothing and returns
        // nothing, which the caller reads as "this venue's share of the day is spent".
        setWhere: sql`${musicVenueSearches.spent} < ${input.cap}`,
      })
      .returning({ spent: musicVenueSearches.spent })
    if (row === undefined) {
      // The cap turned the update away, so nothing came back: read what stands, for the answer.
      const [stored] = await tx
        .select({ spent: musicVenueSearches.spent })
        .from(musicVenueSearches)
        .where(
          and(
            eq(musicVenueSearches.venueId, input.venueId),
            eq(musicVenueSearches.providerKind, input.providerKind),
            eq(musicVenueSearches.quotaDate, input.quotaDate),
          ),
        )
      return { ok: false, spent: stored?.spent ?? input.cap, ration: input.cap, created: false }
    }
    // A row is only ever created with one unit and only ever incremented from there, so a venue
    // standing at exactly one unit is a venue whose row this call made. Read from the statement's
    // own answer rather than from a system column, so what it means is on the page.
    return { ok: true, spent: row.spent, ration: input.cap, created: row.spent === 1 }
  })
}
