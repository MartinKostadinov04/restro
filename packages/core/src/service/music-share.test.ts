// A venue's share of the platform's daily music-search ration (#963) on a real Postgres, as the
// restro_app role: a venue is held to its share while another venue has spent anything that quota
// day; the venue alone on the day may spend the whole ration and is cut back to its share as soon
// as a second venue spends; and the quota day is what resets the counting. Skipped without a
// database.
import { musicVenueSearches, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { provisionVenue } from '../apply/provision'
import { hasDatabase, testSlug } from '../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { spendVenueSearchShare } from './music-share'

/** Small stand-ins for the platform's real 30 of 90, so the tests drive the rule and not a loop. */
const SHARE = 3
const RATION = 9
const KIND = 'test-music'
const DAY = '2026-12-06'
const NEXT_DAY = '2026-12-07'

describe.skipIf(!hasDatabase)('a venue’s share of the music-search ration (#963)', () => {
  let world: ServiceWorld
  /** A second venue of the same organisation, so both are in one tenant's view of the day. */
  let other: string
  let spentDays = 0

  beforeAll(async () => {
    world = await openServiceWorld('music-share')
    const venue = await provisionVenue(world.app, world.tenantId, {
      name: 'Second club',
      slug: testSlug('music-share-2'),
    })
    other = venue.id
  })

  afterAll(async () => {
    await world?.close()
  })

  /** A quota day of its own per test, so no test spends another's share. */
  function day(): string {
    spentDays += 1
    return `2026-11-${String(spentDays).padStart(2, '0')}`
  }

  function spend(venueId: string, quotaDate: string, ration = RATION) {
    return spendVenueSearchShare(world.app, {
      tenantId: world.tenantId,
      venueId,
      providerKind: KIND,
      quotaDate,
      share: SHARE,
      ration,
      now: new Date('2026-12-06T21:00:00Z'),
      jobId: 'music-share-test',
    })
  }

  it('holds a venue to its share once another venue has spent that day, and serves the other', async () => {
    const quota = day()
    // The second venue spends first, so neither is alone on the day any more.
    expect((await spend(other, quota)).ok).toBe(true)
    for (let unit = 1; unit <= SHARE; unit += 1) {
      const answer = await spend(world.venueId, quota)
      expect(answer).toMatchObject({ ok: true, spent: unit, ration: SHARE })
    }
    const past = await spend(world.venueId, quota)
    expect(past).toMatchObject({ ok: false, spent: SHARE, ration: SHARE })
    // The other venue still has units of its own share: one room's share is not the platform's.
    expect((await spend(other, quota)).ok).toBe(true)
  })

  it('lets the only venue spending that day have the whole ration', async () => {
    const quota = day()
    for (let unit = 1; unit <= RATION; unit += 1) {
      const answer = await spend(world.venueId, quota)
      expect(answer).toMatchObject({ ok: true, spent: unit, ration: RATION })
    }
    // Past the ration it is refused by its own counter, not by the share.
    expect(await spend(world.venueId, quota)).toMatchObject({ ok: false, ration: RATION })
  })

  it('cuts that venue back to its share as soon as a second venue spends', async () => {
    const quota = day()
    // Alone, it goes past what a share would allow.
    for (let unit = 1; unit <= SHARE + 1; unit += 1) {
      expect((await spend(world.venueId, quota)).ok).toBe(true)
    }
    expect((await spend(other, quota)).ok).toBe(true)
    // Now two venues have spent, so the first is held to its share — which it is already past.
    const past = await spend(world.venueId, quota)
    expect(past).toMatchObject({ ok: false, spent: SHARE + 1, ration: SHARE })
  })

  it('counts by the quota day: a new day starts the share again', async () => {
    expect((await spend(other, DAY)).ok).toBe(true)
    for (let unit = 1; unit <= SHARE; unit += 1) {
      expect((await spend(world.venueId, DAY)).ok).toBe(true)
    }
    expect((await spend(world.venueId, DAY)).ok).toBe(false)
    // The service's day turns and the same venue may spend again; the day before is left as it was.
    expect(await spend(world.venueId, NEXT_DAY)).toMatchObject({ ok: true, spent: 1 })
    expect(await rowsOf(DAY)).toEqual([{ spent: SHARE, source: 'guest' }])
    expect(await rowsOf(NEXT_DAY)).toEqual([{ spent: 1, source: 'guest' }])
  })

  it('carries its provenance on every row (rule 2)', async () => {
    const quota = day()
    await spend(world.venueId, quota)
    const rows = await withTenant(world.app, world.tenantId, (tx) =>
      tx
        .select({
          source: musicVenueSearches.source,
          actor: musicVenueSearches.actor,
          jobId: musicVenueSearches.jobId,
        })
        .from(musicVenueSearches)
        .where(mine(quota)),
    )
    expect(rows).toEqual([{ source: 'guest', actor: 'guest', jobId: 'music-share-test' }])
  })

  /** This venue's row on `quotaDate`, as stored. */
  function rowsOf(quotaDate: string) {
    return withTenant(world.app, world.tenantId, (tx) =>
      tx
        .select({ spent: musicVenueSearches.spent, source: musicVenueSearches.source })
        .from(musicVenueSearches)
        .where(mine(quotaDate)),
    )
  }

  function mine(quotaDate: string) {
    return and(
      eq(musicVenueSearches.venueId, world.venueId),
      eq(musicVenueSearches.providerKind, KIND),
      eq(musicVenueSearches.quotaDate, quotaDate),
    )
  }
})
