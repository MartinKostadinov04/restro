// Which venues the hourly backup counts as in service (#1346), on Postgres: a table staff opened by
// hand outside opening hours counts its venue, hours set or not, until the next closing. The dump
// itself is in db-backup.test.ts, which needs the PostgreSQL client tools; this file does not.

import { DEFAULT_ORDERING_SETTINGS, newId } from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { anyVenueInService } from '../src/jobs/db-backup'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

describe.skipIf(!hasDatabase)('a venue with a table staff opened by hand (#1346)', () => {
  // Open Friday 22:00 to Saturday 05:30, Sofia: 19:00Z to 02:30Z.
  const HOURS = {
    ...DEFAULT_ORDERING_SETTINGS.serviceHours,
    fri: { opens: '22:00', lastOrders: '04:30', closes: '05:30' },
  }
  const BEFORE_OPENING = new Date('2026-10-23T17:00:00Z')
  const NEXT_DAY = new Date('2026-10-24T08:00:00Z')

  let db: TestDatabase
  let pool: DbPool
  const tenantId = newId('tn')

  const query = (sql: string, values: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, (client) => client.query(sql, values))

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-backup-hours-tests', max: 2 })
    await prepareTenant(pool, { tenantId, name: 'Backup hours club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Backup hours club', $2)`,
      [tenantId, `backup-hours-${newId('tn').slice(3, 11)}`],
    )
  })
  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })
  // Only the test's own venue is live.
  beforeEach(() => query('update restro.venues set archived_at = now() where archived_at is null'))

  /** A venue with those hours and one table with an open sitting opened at `openedAt`. */
  async function venueWithTable(openedAt: Date, hours: unknown = HOURS, mark = true) {
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Hours Bar',
      slug: testSlug('backup'),
    })
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venue.id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: hours })],
    )
    const area = await createArea(pool, seedAuthority(tenantId), venue.id, 'Hall')
    if (!area.ok) throw new Error(area.reason)
    const table = await createTable(pool, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: null,
      number: '1',
    })
    if (!table.ok) throw new Error(table.reason)
    await query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_at, opened_how,
          opened_outside_hours, source, actor, job_id)
       values ($1, $2, $3, $4, '2026-10-23', $5, 'one', $6, 'restro', 'system', 'test-seed')`,
      [newId('st'), tenantId, venue.id, table.table.id, openedAt, mark],
    )
    return venue.id
  }

  it('counts as active outside its hours', async () => {
    await venueWithTable(BEFORE_OPENING)
    expect(await anyVenueInService(pool, BEFORE_OPENING)).toBe(true)
  })

  it('counts as active when it has no opening hours', async () => {
    await venueWithTable(BEFORE_OPENING, DEFAULT_ORDERING_SETTINGS.serviceHours)
    expect(await anyVenueInService(pool, NEXT_DAY)).toBe(true)
  })

  it('does not count once that table is closed', async () => {
    const venueId = await venueWithTable(BEFORE_OPENING, DEFAULT_ORDERING_SETTINGS.serviceHours)
    await query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where venue_id = $1`,
      [venueId],
    )
    expect(await anyVenueInService(pool, BEFORE_OPENING)).toBe(false)
  })

  it('does not count a table only kept open for a payment past the next closing', async () => {
    await venueWithTable(BEFORE_OPENING)
    expect(await anyVenueInService(pool, NEXT_DAY)).toBe(false)
  })

  it('does not count an archived venue', async () => {
    const venueId = await venueWithTable(BEFORE_OPENING)
    await query('update restro.venues set archived_at = now() where id = $1', [venueId])
    expect(await anyVenueInService(pool, BEFORE_OPENING)).toBe(false)
  })

  it('without the mark keeps to the hours, with the extra hour after closing', async () => {
    await venueWithTable(BEFORE_OPENING, HOURS, false)
    expect(await anyVenueInService(pool, BEFORE_OPENING)).toBe(false)
    expect(await anyVenueInService(pool, new Date('2026-10-24T03:29:00Z'))).toBe(true)
    expect(await anyVenueInService(pool, new Date('2026-10-24T03:30:00Z'))).toBe(false)
  })
})
