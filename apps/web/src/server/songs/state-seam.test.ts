// `GET /api/songs` against a real Postgres (#1133): the seam between what the service reads and
// what the wire accepts. `handleSongsState` ends in `SongsStateSchema.parse(read)` inside a `try`,
// so a field the read gained and the schema does not know turns every guest's state read into a
// 500. Until now the two met only in Playwright: the shell's own test hands the schema an object
// built by hand (data that already fits it), and the other tests of this folder stub the core
// service. Here the handler runs whole, with the real pool and the real `readGuestSongs`, and the
// one thing asked is that the answer is 200.
//
// What a failure looks like: the handler catches the schema's error, logs `songs_state_failed` and
// answers `{ code: 'failed' }` with 500, so the test fails on 200 against 500 and the schema's own
// message is in the log, not in the assertion. The assertion's message says where to look.
import { newId } from '@restro/core'
import { setModules, setOpenedModules } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { SongsStateSchema } from '@restro/shell'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getPool } from '@/server/db'
import { VolumeLimiter } from '@/server/guard/network-volume'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'

import { handleSongsState, SONG_READ_LIMITS } from './guest-api'

const NOW = new Date('2026-12-15T21:00:00Z')

/** The service days around `NOW`, whatever the venue's zone and day end make of it. */
const NIGHTS = ['2026-12-14', '2026-12-15', '2026-12-16']

describe.skipIf(!hasDatabase)('GET /api/songs on a real venue (as the restro_app role)', () => {
  const tenant = newId('tn')
  let owner: pg.Pool
  let venueId: string

  /** A venue that runs song requests with the door open, a price and a greeting price. */
  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await prepareTenant(pool, { tenantId: tenant, name: 'Songs seam club' })
    venueId = (await prepareVenue(pool, tenant, { name: 'Main', slug: testSlug('songs') })).id
    await setOpenedModules(pool, tenant, { venueId, opened: { song_requests: true } })
    await setModules(pool, tenant, { venueId, modules: { song_requests: true } })
    const seeded = ["'restro'", "'system'", "'test-seed'"].join(', ')
    await owner.query(
      `insert into restro.song_settings
         (tenant_id, venue_id, requests_on, greetings_on, source, actor, job_id)
       values ($1, $2, true, true, ${seeded})`,
      [tenant, venueId],
    )
    await owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 500, 300, 'EUR', ${seeded})`,
      [newId('pl'), tenant, venueId],
    )
    for (const night of NIGHTS) {
      await owner.query(
        `insert into restro.song_nights
           (tenant_id, venue_id, service_date, requests_open, opened_at, source, actor, job_id)
         values ($1, $2, $3, true, now(), ${seeded})`,
        [tenant, venueId, night],
      )
    }
  })

  afterAll(async () => {
    if (owner) {
      for (const table of [
        'song_nights',
        'song_prices',
        'song_settings',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  })

  it("answers a venue's real songs read with 200, which its own schema accepts", async () => {
    const response = await handleSongsState(
      new Request(`http://localhost/api/songs?organization=${tenant}&venue=${venueId}`),
      { pool: getPool(), now: () => NOW, reads: new VolumeLimiter(SONG_READ_LIMITS) },
    )
    // A 500 here is the schema refusing what `readGuestSongs` returned: the handler's catch logs
    // the schema's message as `songs_state_failed` and answers `{ code: 'failed' }`. Read that log.
    expect(
      response.status,
      '500 means SongsStateSchema (packages/shell/src/songs.ts) refused what readGuestSongs ' +
        'returned; the schema error is in the `songs_state_failed` log line above',
    ).toBe(200)
    const state = SongsStateSchema.parse(await response.json())
    // The venue was set up open with a price, so the read is the full one and not the empty one.
    expect(state.door).toBe('open')
    expect(state.price).toEqual({ requestMinor: 500, greetingMinor: 300, currency: 'EUR' })
  })
})
