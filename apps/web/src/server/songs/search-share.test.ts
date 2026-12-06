// A venue's share of the platform's daily music-search ration, end to end on a real Postgres, as
// the restro_app role (#963): the read that decides the cap, the venue's own counter and the
// platform's, in the order the search action calls them and with the platform's real numbers.
//
// **Why this is written across two organisations and not two venues of one.** Every club is its own
// organisation here, so the venues sharing the platform's day are in different tenants. A count of
// the venues spending the day taken over `music_venue_searches` would be read inside one tenant's
// row-level security, which sees that tenant's venues alone: every venue would read itself as the
// only one spending and take the whole ration, and the share would protect nothing in exactly the
// case it exists for. That is what the first cut of #963 did. The count therefore lives on the
// platform's own `music_searches` row (`venues_spent`), which is a system row and exact in every
// tenant scope — and only a test that spends from two tenants can tell the two apart, so this file
// does. Do not fold it back into one tenant.
import { newId } from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DAILY_SEARCH_RATION, quotaDate, spendOneSearch, VENUE_SEARCH_SHARE } from '@/music/budget'

import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { spendSearchShare } from './search-share'

/** A provider kind of this file's own, so no other test's rows are in the way. */
const KIND = 'test-share'
const JOB = 'search-share-test'

describe.skipIf(!hasDatabase)(
  'a venue’s share of the search day, across organisations (#963)',
  () => {
    const clubOne = newId('tn')
    const clubTwo = newId('tn')
    let app: DbPool
    let owner: pg.Pool
    let venueOne: string
    let venueTwo: string

    beforeAll(async () => {
      owner = openOwnerPool()
      app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-search-share-tests' })
      await provisionTenant(app, { tenantId: clubOne, name: 'First club' })
      await provisionTenant(app, { tenantId: clubTwo, name: 'Second club' })
      venueOne = (await provisionVenue(app, clubOne, { name: 'One', slug: testSlug('share-1') })).id
      venueTwo = (await provisionVenue(app, clubTwo, { name: 'Two', slug: testSlug('share-2') })).id
    })

    afterAll(async () => {
      await app?.end()
      if (owner) {
        await owner.query('delete from restro.music_venue_searches where tenant_id = any($1)', [
          [clubOne, clubTwo],
        ])
        await owner.query('delete from restro.music_searches where provider_kind = $1', [KIND])
        await cleanUp(owner, { userIds: [], organizationIds: [clubOne, clubTwo] })
        await owner.end()
      }
    })

    /** One search, the way `searchSongsAction` spends for it: this venue's share, then the day's. */
    async function search(tenantId: string, venueId: string, now: Date) {
      const share = await spendSearchShare(app, {
        tenantId,
        venueId,
        providerKind: KIND,
        now,
        jobId: JOB,
      })
      if (!share.ok) return { ok: false as const, cap: share.ration, spent: share.spent }
      const day = await spendOneSearch(app, {
        now,
        jobId: JOB,
        providerKind: KIND,
        firstForVenue: share.created,
      })
      return { ok: day.ok, cap: share.ration, spent: share.spent }
    }

    /** The platform's row for that quota day: units spent, and how many venues spent them. */
    async function platform(now: Date) {
      const { rows } = await owner.query<{ spent: number; venues_spent: number }>(
        'select spent, venues_spent from restro.music_searches where provider_kind = $1 and quota_date = $2',
        [KIND, quotaDate(now)],
      )
      return rows[0]
    }

    it('holds a venue to its share once a venue in another organisation has spent that day', async () => {
      const now = new Date('2026-12-06T21:00:00Z')
      // Alone on the day, the first club may have the whole ration.
      expect(await search(clubOne, venueOne, now)).toMatchObject({
        ok: true,
        cap: DAILY_SEARCH_RATION,
      })
      // A club in another organisation spends one unit. Nothing of its rows is visible to the first
      // club, but the platform's count of venues is — which is the whole point.
      expect(await search(clubTwo, venueTwo, now)).toMatchObject({ ok: true })
      expect(await platform(now)).toMatchObject({ spent: 2, venues_spent: 2 })
      // From here the first club is held to its share, and is refused the moment it is past it.
      for (let unit = 2; unit <= VENUE_SEARCH_SHARE; unit += 1) {
        expect(await search(clubOne, venueOne, now)).toMatchObject({
          ok: true,
          cap: VENUE_SEARCH_SHARE,
          spent: unit,
        })
      }
      expect(await search(clubOne, venueOne, now)).toMatchObject({
        ok: false,
        cap: VENUE_SEARCH_SHARE,
        spent: VENUE_SEARCH_SHARE,
      })
      // The other club is untouched by its neighbour's spending, and the platform's day is nowhere
      // near gone: what stopped the first club was its own share.
      expect(await search(clubTwo, venueTwo, now)).toMatchObject({ ok: true })
      const after = await platform(now)
      expect(after?.spent).toBe(VENUE_SEARCH_SHARE + 2)
      expect(after?.spent).toBeLessThan(DAILY_SEARCH_RATION)
    })

    it('counts venues and not searches, and starts the count again on the next quota day', async () => {
      const now = new Date('2026-12-07T21:00:00Z')
      for (let search_ = 1; search_ <= 3; search_ += 1) {
        expect((await search(clubOne, venueOne, now)).ok).toBe(true)
      }
      expect(await platform(now)).toMatchObject({ spent: 3, venues_spent: 1 })
      expect((await search(clubTwo, venueTwo, now)).ok).toBe(true)
      expect(await platform(now)).toMatchObject({ spent: 4, venues_spent: 2 })
      // A new quota day is a new row, so yesterday's venues do not hold today's clubs to a share.
      const next = new Date('2026-12-08T21:00:00Z')
      expect(await search(clubOne, venueOne, next)).toMatchObject({
        ok: true,
        cap: DAILY_SEARCH_RATION,
      })
      expect(await platform(next)).toMatchObject({ spent: 1, venues_spent: 1 })
    })
  },
)
