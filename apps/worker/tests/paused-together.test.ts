// Venues on one POS that paused together (#920) on Postgres: pauses on connections of different
// organisations are found by the worker, which raises one alert to Restro's team in the
// organisation and venue of the newest pause. The alert holds the count, the POS kind and the
// reason, never a venue; it is raised again only when the count grew and 10 minutes passed.

import { type IntegrationId, newId, type VenueId } from '@restro/core'
import { createIntegration, mapBarsyVenue, upsertBarsyVenues } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ConnectionBreakers } from '../src/jobs/breaker'
import { raisePausedTogether } from '../src/jobs/paused-together'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const MIN = 60_000

describe.skipIf(!hasDatabase)('one team alert when venues on one POS pause together', () => {
  let db: TestDatabase
  let pool: DbPool
  let log: Awaited<ReturnType<typeof createLogger>>
  const lines: { fields: unknown; message: string }[] = []
  let host = 0

  interface Club {
    tenantId: string
    venueId: VenueId
    integrationId: IntegrationId
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  /** A club of its own: an organisation, a venue and a sim connection mapped to it. */
  async function club(): Promise<Club> {
    const tenantId = newId('tn')
    await prepareTenant(pool, { tenantId, name: 'Together club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Together club', $2)`,
      [tenantId, `together-${newId('tn').slice(3, 11)}`],
    )
    host += 1
    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `127.0.0.1:${9500 + host}`,
      })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Secret Venue Name',
      slug: testSlug('together'),
    })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Secret Venue Name' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    return {
      tenantId,
      venueId: venue.id as VenueId,
      integrationId: integrationId as IntegrationId,
    }
  }

  /** The connection pauses for a refusal of its login, as the breaker does. */
  async function pauseIt(club: Club): Promise<void> {
    const env = { pool, log, now: () => new Date() }
    await new ConnectionBreakers(() => 0.5).record(
      env,
      { tenantId: club.tenantId, integrationId: club.integrationId },
      {
        kind: 'refused',
        cause: 'credentials',
        failure: { class: 'refused', posCode: 'credentials' },
      },
    )
  }

  const groupAlerts = () =>
    query<{
      tenant_id: string
      venue_id: string
      subject_id: string
      audience: string
      details: object
    }>(
      `select tenant_id, venue_id, subject_id, audience, details from restro.alerts
       where kind = 'connections_paused_together' order by raised_at`,
    )

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-together-tests', max: 4 })
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => lines.push(JSON.parse(line)) },
    })
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  it('raises one alert for pauses in two organisations, then one more for a third after 10 minutes', async () => {
    const first = await club()
    const second = await club()
    await pauseIt(first)
    // One pause is no group.
    expect(await raisePausedTogether(pool, log, Date.now())).toBe(0)
    await pauseIt(second)

    expect(await raisePausedTogether(pool, log, Date.now())).toBe(1)
    const [alert, ...more] = await groupAlerts()
    expect(more).toEqual([])
    // The row sits on the newest pause's organisation and venue, for Restro's team alone.
    expect(alert).toMatchObject({
      tenant_id: second.tenantId,
      venue_id: second.venueId,
      subject_id: second.integrationId,
      audience: 'restro',
    })
    expect(alert?.details).toEqual({
      posKind: 'sim',
      count: 2,
      minutes: 5,
      reason: 'credentials',
    })
    expect(JSON.stringify(alert?.details)).not.toMatch(/Secret|vn_|tn_/)

    // Nothing again while the count has not grown, whatever the time.
    expect(await raisePausedTogether(pool, log, Date.now() + 8 * MIN)).toBe(0)

    // A third pause adds one more alert, but not within 10 minutes of the last.
    const third = await club()
    await pauseIt(third)
    expect(await raisePausedTogether(pool, log, Date.now() + 2 * MIN)).toBe(0)
    expect(await raisePausedTogether(pool, log, Date.now() + 11 * MIN)).toBe(1)
    const all = await groupAlerts()
    expect(all.map((row) => (row.details as { count: number }).count)).toEqual([2, 3])
    expect(all[1]?.tenant_id).toBe(third.tenantId)
    // And once more nothing.
    expect(await raisePausedTogether(pool, log, Date.now() + 12 * MIN)).toBe(0)
  })

  it('logs fixed codes and counts only', () => {
    const mine = lines.filter((line) => JSON.stringify(line).includes('paused together'))
    const text = JSON.stringify(mine)
    expect(mine).toHaveLength(2)
    expect(text).not.toMatch(/Secret|127\.0\.0\.1|vn_|tn_|in_/)
  })
})
