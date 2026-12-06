// The ration's own arithmetic and its day (#522; D182). The counting itself is one SQL statement
// and is covered where the database is: what is checked here is that the day is the service's own
// (midnight Pacific Time) and that the numbers stay below the service's published ceiling.
import { describe, expect, it } from 'vitest'

import {
  DAILY_SEARCH_RATION,
  QUOTA_TIME_ZONE,
  quotaDate,
  SERVICE_SEARCH_CEILING,
  searchCapFor,
  VENUE_SEARCH_SHARE,
  WARN_AT_SPENT,
} from './budget'

describe("the search's daily ration (#522)", () => {
  it('stays below the service’s published ceiling, with headroom', () => {
    expect(DAILY_SEARCH_RATION).toBeLessThan(SERVICE_SEARCH_CEILING)
    // What stops a night must be our own counter, never the service's refusal.
    expect(SERVICE_SEARCH_CEILING - DAILY_SEARCH_RATION).toBeGreaterThanOrEqual(5)
    expect(WARN_AT_SPENT).toBeGreaterThan(DAILY_SEARCH_RATION / 2)
    expect(WARN_AT_SPENT).toBeLessThan(DAILY_SEARCH_RATION)
  })

  it("counts in the service's quota day, which turns at midnight Pacific Time", () => {
    expect(QUOTA_TIME_ZONE).toBe('America/Los_Angeles')
    // 07:59 UTC on 1 December is 23:59 PST on 30 November: still the service's old day, although
    // Sofia and UTC have both turned over.
    expect(quotaDate(new Date('2026-12-01T07:59:00Z'))).toBe('2026-11-30')
    expect(quotaDate(new Date('2026-12-01T08:00:00Z'))).toBe('2026-12-01')
    // In summer the offset is seven hours, and the boundary moves with it.
    expect(quotaDate(new Date('2026-07-01T06:59:00Z'))).toBe('2026-06-30')
    expect(quotaDate(new Date('2026-07-01T07:00:00Z'))).toBe('2026-07-01')
  })

  it('gives one venue a third of the day, so no room can take everybody’s (#963)', () => {
    expect(VENUE_SEARCH_SHARE).toBe(30)
    expect(VENUE_SEARCH_SHARE * 3).toBe(DAILY_SEARCH_RATION)
    // A share, never the whole day: the point of it is that the venue which spends the day need
    // not be the venue that loses it.
    expect(VENUE_SEARCH_SHARE).toBeLessThan(DAILY_SEARCH_RATION)
  })

  it('gives a venue the whole ration only while it is the one spending the day (#963)', () => {
    // Nobody has spent the day yet, and the venue about to take its first unit of it: alone.
    expect(searchCapFor(0)).toBe(DAILY_SEARCH_RATION)
    expect(searchCapFor(1)).toBe(DAILY_SEARCH_RATION)
    // The moment a second venue anywhere on the platform has spent a unit, every venue is held to
    // its share — which is why this reads the platform's own count and not one tenant's rows.
    expect(searchCapFor(2)).toBe(VENUE_SEARCH_SHARE)
    expect(searchCapFor(40)).toBe(VENUE_SEARCH_SHARE)
  })

  it('resets a venue’s share on the quota day, which is the one the ration counts in (#963)', () => {
    // Both counters are keyed by this same date, so a venue's share turns with the platform's day
    // and never with the club's night: 05:00 in Sofia is still last night at the club, and the
    // share only starts again once Pacific Time says the quota day has.
    expect(quotaDate(new Date('2026-11-30T02:00:00Z'))).toBe('2026-11-29')
    expect(quotaDate(new Date('2026-11-30T08:00:00Z'))).toBe('2026-11-30')
  })

  it('never takes the venue’s own service day for the service’s (D45 is a night, this is a quota)', () => {
    // 05:00 in Sofia is still last night at a club (the service day ends at 07:00) but it is
    // already a new quota day only if Pacific Time says so: 02:00 UTC is 18:00 PST the day before.
    expect(quotaDate(new Date('2026-11-30T02:00:00Z'))).toBe('2026-11-29')
  })
})
