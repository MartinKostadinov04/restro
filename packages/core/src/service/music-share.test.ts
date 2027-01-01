// A venue's share of the platform's daily music-search ration (#963) on a real Postgres, as the
// restro_app role: the cap the caller gives is enforced inside the statement, the quota day is what
// resets the counting, every row carries its provenance, and the answer says when it was this call
// that created the venue's row for the day — which is how the platform's count of venues spending
// the day rises once per venue and not once per search.
//
// What decides *which* cap a venue gets is not here: it is the caller's, because it is a fact about
// the whole platform (`music_searches.venues_spent`) and these rows are one tenant's. That decision
// is proved end to end, across two organisations, in
// `apps/web/src/server/songs/search-share.test.ts`. Skipped without a database.
import { musicVenueSearches, withTenant } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, testSlug } from '../apply/test-database'
import { prepareVenue } from '../testing/prepare-venue'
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
  /** A second venue, for the cases that are about two venues counting separately. */
  let other: string
  let spentDays = 0

  beforeAll(async () => {
    world = await openServiceWorld('music-share')
    const venue = await prepareVenue(world.app, world.tenantId, {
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

  function spend(venueId: string, quotaDate: string, cap = SHARE) {
    return spendVenueSearchShare(world.app, {
      tenantId: world.tenantId,
      venueId,
      providerKind: KIND,
      quotaDate,
      cap,
      now: new Date('2026-12-06T21:00:00Z'),
      jobId: 'music-share-test',
    })
  }

  it('holds a venue to the cap it was given, and leaves the other venue its own', async () => {
    const quota = day()
    expect((await spend(other, quota)).ok).toBe(true)
    for (let unit = 1; unit <= SHARE; unit += 1) {
      const answer = await spend(world.venueId, quota)
      expect(answer).toMatchObject({ ok: true, spent: unit, ration: SHARE })
    }
    const past = await spend(world.venueId, quota)
    expect(past).toMatchObject({ ok: false, spent: SHARE, ration: SHARE })
    // The other venue still has units of its own: one venue's cap is never the platform's.
    expect((await spend(other, quota)).ok).toBe(true)
  })

  it('lets a venue given the whole ration spend it, and stops it there', async () => {
    const quota = day()
    for (let unit = 1; unit <= RATION; unit += 1) {
      const answer = await spend(world.venueId, quota, RATION)
      expect(answer).toMatchObject({ ok: true, spent: unit, ration: RATION })
    }
    // Past the ration it is refused by that cap, exactly as a smaller one refuses.
    expect(await spend(world.venueId, quota, RATION)).toMatchObject({ ok: false, ration: RATION })
  })

  it('cuts a venue off at once when the cap it is given drops below what it has spent', async () => {
    const quota = day()
    // While it was alone it was given the whole ration, and went past what a share would allow.
    for (let unit = 1; unit <= SHARE + 1; unit += 1) {
      expect((await spend(world.venueId, quota, RATION)).ok).toBe(true)
    }
    // A second venue has spent since, so the caller now gives it its share — which it is past.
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

  it('says it created the venue’s row only on that venue’s first unit of the day', async () => {
    const quota = day()
    // What the caller adds to `music_searches.venues_spent`: once for this venue on this day, so
    // the platform's number is a count of venues and never a count of searches.
    expect(await spend(world.venueId, quota)).toMatchObject({ created: true, spent: 1 })
    expect(await spend(world.venueId, quota)).toMatchObject({ created: false, spent: 2 })
    expect(await spend(other, quota)).toMatchObject({ created: true, spent: 1 })
    expect(await spend(world.venueId, day())).toMatchObject({ created: true, spent: 1 })
    // A refusal creates nothing, so it adds nothing to the platform's count either.
    const quotaFull = day()
    for (let unit = 1; unit <= SHARE; unit += 1) await spend(world.venueId, quotaFull)
    expect(await spend(world.venueId, quotaFull)).toMatchObject({ ok: false, created: false })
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
