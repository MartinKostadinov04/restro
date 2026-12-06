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
//   1. **A share, with a single-venue exception.** A venue is held to its share of the ration,
//      except while it is the only venue that has spent anything on that quota day, when it may
//      spend the whole ration. A flat share would leave most of a paid-for day unused while one
//      club is live, which is the opposite of the point. As soon as a second venue spends, both are
//      held to their share again — the first may already be past it and is then cut off at once,
//      which is accepted: the failure is graceful (D174 narrows the search, nothing breaks).
//   2. **Counted before the call, never given back,** exactly as the platform's own row is: the
//      service charges a unit for an invalid request too, so a rollback would let a broken night
//      spend the day twice over. A venue inside its share that then finds the platform's ration
//      gone has spent a share unit for nothing. Accepted: it only ever makes us more cautious.
//   3. **The quota day is the service's, not ours.** The caller works it out in the service's own
//      zone (`quotaDate`) and hands it over; nothing here knows about a venue's time zone or its
//      service day (D45 is a night of service; this is someone else's quota).
//
// The share and the ration are this function's arguments rather than its own constants: they live
// in code beside the ration they are a fraction of, with the service's published numbers and their
// source cited, and this module is the one that writes them down.
//
// **What row-level security means here.** The counters are tenant data (`music_venue_searches`),
// so this transaction sees the rows of one tenant. "The only venue that has spent anything" is
// therefore read across that tenant's venues, not across every tenant's: on a platform of one
// organisation — the pilot — that is the whole platform, and with two venues of one organisation
// live each is held to its share as written. Two venues in *different* organisations each read
// themselves as alone and each may spend the platform's remaining ration; the platform's own
// counter still caps the day at the ration, so that case degrades to the behaviour before #963
// rather than to anything worse. A cross-tenant count would need a pinned SECURITY DEFINER
// function of its own, which is not this ticket's to add.

import { type DbPool, musicVenueSearches } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, eq, sql } from 'drizzle-orm'

/** What a venue's share looks like after an attempt to spend one unit of it. */
export interface VenueSearchShare {
  /** True when the venue may go on to the platform's ration: by then its own unit is counted. */
  readonly ok: boolean
  /** How many units of the quota day this venue has spent, after this attempt. */
  readonly spent: number
  /** What this venue was allowed on this quota day: its share, or the ration while it is alone. */
  readonly ration: number
}

/** What spending one unit of a venue's share needs. */
export interface SpendVenueSearchShareInput {
  readonly tenantId: string
  readonly venueId: string
  /** The music service, as its package names itself. */
  readonly providerKind: string
  /** The service's own quota day, `YYYY-MM-DD` (the caller's `quotaDate`). */
  readonly quotaDate: string
  /** What one venue may spend of the quota day while another venue has spent anything. */
  readonly share: number
  /** The platform's whole ration: what this venue may spend while it is the only one spending. */
  readonly ration: number
  readonly now: Date
  /** The id the server made for this web request (rule 2). */
  readonly jobId: string
}

/**
 * Counts one unit of this venue's share of the quota day and answers whether the call may go ahead.
 *
 * The count is one upsert with the cap inside its own `where`, so two guests at the same venue
 * cannot both take its last unit: the row is locked by the upsert. The cap is read first, in the
 * same transaction — how many *other* venues have spent anything on this quota day, and what this
 * venue has spent already.
 */
export async function spendVenueSearchShare(
  pool: DbPool,
  input: SpendVenueSearchShareInput,
): Promise<VenueSearchShare> {
  return withTenantWrite(pool, input.tenantId, async (tx): Promise<VenueSearchShare> => {
    const day = and(
      eq(musicVenueSearches.providerKind, input.providerKind),
      eq(musicVenueSearches.quotaDate, input.quotaDate),
    )
    const [counted] = await tx
      .select({
        // The quota day's other venues, and this venue's own count, in one round trip.
        others: sql<string>`count(distinct ${musicVenueSearches.venueId}) filter (where ${musicVenueSearches.venueId} <> ${input.venueId})`,
        mine: sql<string>`coalesce(max(${musicVenueSearches.spent}) filter (where ${musicVenueSearches.venueId} = ${input.venueId}), 0)`,
      })
      .from(musicVenueSearches)
      .where(day)
    const alone = Number(counted?.others ?? 0) === 0
    const cap = alone ? input.ration : input.share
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
        setWhere: sql`${musicVenueSearches.spent} < ${cap}`,
      })
      .returning({ spent: musicVenueSearches.spent })
    if (row === undefined) return { ok: false, spent: Number(counted?.mine ?? cap), ration: cap }
    return { ok: true, spent: row.spent, ration: cap }
  })
}
