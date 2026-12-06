// The music search's daily ration (#522; D182).
//
// The service's search bucket is small and the whole platform shares one key, so the ration is the
// platform's too. Three things keep it honest:
//
//   1. **We ration below the service's ceiling, as the MVP does.** The ceiling is the service's
//      own published number; our ration is lower, so what stops a night is our own counter and
//      never the service refusing a call. Every number below says where it came from.
//   2. **A unit is counted before the call and never given back.** "All API requests, including
//      invalid requests, incur a quota cost of at least one point"
//      (developers.google.com/youtube/v3/determine_quota_cost, read 2026-11-30), so a failed call
//      has already cost us the unit: a rollback would let a broken night spend the day twice over.
//      That is why there is no rollback here.
//   3. **The day is the service's, not ours.** "Daily quotas reset at midnight Pacific Time (PT)"
//      (same page), so the row's key is the date in `America/Los_Angeles` — never the venue's time
//      zone, never the service day, never UTC.
//
// When the ration is gone, every song already in our own table stays searchable and requestable
// (D174) and the guest is told in plain words that the search is narrower tonight; nothing here is
// silent about it.

import { serviceDate } from '@restro/core'
import { type DbPool, musicSearches, withSystem } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

/**
 * The service's own daily allowance for the rationed bucket: "a default quota allocation of 10,000
 * units per day", of which `search.list` costs 100 units a call —
 * developers.google.com/youtube/v3/determine_quota_cost and
 * developers.google.com/youtube/v3/docs/search/list (both read 2026-11-30), so a hundred searches
 * a day for the whole platform. In code with its source cited and never in a database row: it is
 * the service's number to change, not ours.
 */
export const SERVICE_SEARCH_CEILING = 100

/**
 * What we allow ourselves: ninety of the hundred. The ten we leave are deliberate headroom — a
 * call we send that the service counts but we do not (a network error after it arrived, a retry
 * the service saw twice), and the units anything else on the key might take. So the thing that
 * stops us is always our own counter, which we can explain to a guest, and never the service's
 * refusal, which we cannot.
 */
export const DAILY_SEARCH_RATION = 90

/**
 * What **one venue** may spend of that day while any other venue has spent anything on it: a third
 * of the ration (#963). One key serves every venue (D182), so without this one room's guests — or
 * one script on their wi-fi — could end the wider search for every other club until the quota day
 * turns, and the venue that spent the day need not be the venue that loses it.
 *
 * A third, and not a flat third: a venue that is the **only** one to have spent anything on the
 * quota day may spend the whole remaining ration (`spendVenueSearchShare`). With one club live, a
 * flat third would cut it off at 30 while we pay for 90 and leave 60 unused every day; with two
 * live, each is held to its third again. Past its share a venue's guests get the narrower search
 * D174 already describes, while the other venues still have units.
 */
export const VENUE_SEARCH_SHARE = Math.floor(DAILY_SEARCH_RATION / 3)

/**
 * Where the log says the day is running out: three quarters of the ration (67 of 90). Early enough
 * for Martin to see it in the evening's logs and ask the service for more, late enough not to cry
 * wolf on a busy Saturday. No alert row and no e-mail: this is operational noise about the
 * platform, not a venue's problem, and the Log is a venue's (D122 §7).
 */
export const WARN_AT_SPENT = Math.floor(DAILY_SEARCH_RATION * 0.75)

/** The quota day the service counts in: the calendar date in Pacific Time (see above). */
export const QUOTA_TIME_ZONE = 'America/Los_Angeles'

/**
 * The service's quota day `at` falls in, as `YYYY-MM-DD`. A plain calendar date in that zone: the
 * service's day turns at midnight, so `dayEndsAt` is `00:00` and never the venue's 07:00 (D45 is
 * about a night of service, and this is about someone else's quota).
 */
export function quotaDate(at: Date): string {
  return serviceDate(at, QUOTA_TIME_ZONE, '00:00')
}

/** What the ration looks like after an attempt to spend one unit of it. */
export interface RationState {
  /** True when the call may go ahead: by then the unit is already counted. */
  readonly ok: boolean
  /** How many units of the service's day are spent, after this attempt. */
  readonly spent: number
  /** The ration itself, so no caller has to know the number. */
  readonly ration: number
}

/**
 * Counts one unit of today's ration against the service's quota day and answers whether the call
 * may go ahead. One statement, so two guests searching at the same moment cannot both take the
 * last unit: the row is locked by the upsert, and the ration is in the statement's own `where`.
 *
 * The row is upserted through `withSystem`, the way the worker upserts its heartbeat: the ration is
 * the search layer's own operational state, platform-wide, with no tenant and no venue. It carries
 * `source`, `actor` and `job` (rule 2) and no layer.
 */
export async function spendOneSearch(
  pool: DbPool,
  input: { readonly now: Date; readonly jobId: string; readonly providerKind: string },
): Promise<RationState> {
  const quota = quotaDate(input.now)
  const spent = await withSystem(pool, async (tx) => {
    const [row] = await tx
      .insert(musicSearches)
      .values({
        providerKind: input.providerKind,
        quotaDate: quota,
        spent: 1,
        firstSpentAt: input.now,
        lastSpentAt: input.now,
        source: 'guest',
        actor: 'guest',
        jobId: input.jobId,
      })
      .onConflictDoUpdate({
        target: [musicSearches.providerKind, musicSearches.quotaDate],
        set: { spent: sql`${musicSearches.spent} + 1`, lastSpentAt: input.now },
        // The ration, inside the statement: a row already at the ration updates nothing and
        // returns nothing, which the caller reads as "the service's day is spent".
        setWhere: sql`${musicSearches.spent} < ${DAILY_SEARCH_RATION}`,
      })
      .returning({ spent: musicSearches.spent })
    return row?.spent ?? null
  })
  if (spent === null) return { ok: false, spent: DAILY_SEARCH_RATION, ration: DAILY_SEARCH_RATION }
  return { ok: true, spent, ration: DAILY_SEARCH_RATION }
}

/**
 * What today's ration looks like without spending any of it: what a guest's screen is told when the
 * search is narrower than usual, and what a report would read.
 */
export async function searchesSpent(
  pool: DbPool,
  input: { readonly now: Date; readonly providerKind: string },
): Promise<RationState> {
  const quota = quotaDate(input.now)
  const spent = await withSystem(pool, async (tx) => {
    const [row] = await tx
      .select({ spent: musicSearches.spent })
      .from(musicSearches)
      .where(
        and(eq(musicSearches.providerKind, input.providerKind), eq(musicSearches.quotaDate, quota)),
      )
    return row?.spent ?? 0
  })
  return { ok: spent < DAILY_SEARCH_RATION, spent, ration: DAILY_SEARCH_RATION }
}
