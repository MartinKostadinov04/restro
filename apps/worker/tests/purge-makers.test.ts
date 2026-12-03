// An archived staff member's name comes off the bookings they took at their `retain_until`, 18
// months after the archiving (D186, #788), on Postgres:
//
//   - the purge tick's step (`clearArchivedMakers`, the app role through `applyService`) clears
//     `made_by` of a member past their `retain_until` and not a day before; an active member and
//     one archived 17 months ago keep their name on their bookings;
//   - it is an update: the booking row stays, and its provenance is the worker's, not the member's;
//   - the service purge (as restro_purge) then erases the member nothing else names, and still
//     keeps one a private note names.
//
// Skipped without a database or the purge role.
import { newId } from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { purgeService } from '../src/jobs/purge'
import { clearArchivedMakers, venuesWithArchivedMakers } from '../src/jobs/purge-makers'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const hasPurge =
  hasDatabase && (process.env.DATABASE_PURGE_PASSWORD || process.env.DATABASE_URL_PURGE)

/** The tick's clock. */
const NOW = new Date('2026-10-26T12:00:00Z')
const DAY_MS = 86_400_000
const OLD_DAY = '2025-04-01'
const SEED = ['staff', 'staff:sm_seed', 'test-seed'] as const
const JOB = 'purge-makers-test'
const quiet = { warn: () => undefined }

describe.skipIf(!hasPurge)("clearing an archived maker's name off their bookings (D186)", () => {
  let db: TestDatabase
  let pool: DbPool
  let purgePool: DbPool
  const tenantId = newId('tn')
  let venueId: string
  const staff: Record<string, string> = {}
  const booking: Record<string, string> = {}

  const query = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(text, values)).rows as T[])
  const exists = async (table: string, id: string) =>
    (await query(`select 1 from restro.${table} where id = $1`, [id])).length === 1
  const madeBy = async (id: string) =>
    (
      await query<{ made_by: string | null }>(
        `select made_by from restro.reservations where id = $1`,
        [id],
      )
    )[0]?.made_by

  /** A staff member, archived with this `retain_until` (and the archiving 18 months before it). */
  async function member(retainUntil: Date | null) {
    const id = newId('sm')
    const archivedAt =
      retainUntil === null ? null : new Date(retainUntil.getTime() - 548 * DAY_MS).toISOString()
    await query(
      `insert into restro.staff_members
         (id, tenant_id, display_name, archived_at, retain_until, source, actor, job_id)
       values ($1, $2, 'Hostess', $3, $4, $5, $6, $7)`,
      [id, tenantId, archivedAt, retainUntil?.toISOString() ?? null, ...SEED],
    )
    return id
  }
  /** A booking the member took. */
  async function bookingBy(staffId: string) {
    const id = newId('rv')
    await query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          made_by, source, actor, job_id)
       values ($1, $2, $3, $4, now(), 'booking', 'finished', 4, 'Ivan', $5, $6, $7, $8)`,
      [id, tenantId, venueId, OLD_DAY, staffId, ...SEED],
    )
    return id
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-purge-makers-tests', max: 4 })
    purgePool = createPool(db.purgeUrl ?? '', { applicationName: 'restro-worker-purge-makers' })
    await provisionTenant(pool, { tenantId, name: 'Makers club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Makers club', $2)`,
      [tenantId, `makers-${newId('tn').slice(3, 11).toLowerCase()}`],
    )
    venueId = (
      await provisionVenue(pool, tenantId, { name: 'Makers Bar', slug: testSlug('makers') })
    ).id

    staff.active = await member(null)
    staff.seventeen = await member(new Date(NOW.getTime() + 30 * DAY_MS))
    staff.dayBefore = await member(new Date(NOW.getTime() + DAY_MS))
    staff.due = await member(new Date(NOW.getTime() - 1000))
    staff.noted = await member(new Date(NOW.getTime() - 1000))
    for (const [key, id] of Object.entries(staff)) booking[key] = await bookingBy(id)

    // A private note the `noted` member wrote: it still holds them back once the name is off.
    const guest = newId('gu')
    await query(
      `insert into restro.guests (id, tenant_id, venue_id, phone_key, name, source, actor, job_id)
       values ($1, $2, $3, '359888000901', 'Regular', $4, $5, $6)`,
      [guest, tenantId, venueId, ...SEED],
    )
    await query(
      `insert into restro.guest_private_notes
         (tenant_id, venue_id, guest_id, staff_member_id, note, source, actor, job_id)
       values ($1, $2, $3, $4, 'Corner booth', $5, $6, $7)`,
      [tenantId, venueId, guest, staff.noted, ...SEED],
    )
  })

  afterAll(async () => {
    await purgePool?.end()
    await pool?.end()
    await db?.drop()
  })

  it('clears the name at the 18 months and keeps the booking, touching nobody earlier', async () => {
    expect(await venuesWithArchivedMakers(pool, tenantId, NOW)).toEqual([venueId])
    const cleared = await clearArchivedMakers(pool, { tenantId, now: NOW, jobId: JOB }, quiet)
    expect(cleared).toBe(2)

    // Past `retain_until`: the name is off, the booking stays, written by the worker's tick.
    for (const key of ['due', 'noted']) {
      const id = booking[key] ?? ''
      expect(await exists('reservations', id), key).toBe(true)
      expect(await madeBy(id), key).toBeNull()
    }
    const [row] = await query<Record<string, unknown>>(
      `select source, actor, job_id, party_size, party_label, status, service_date::text as day
         from restro.reservations where id = $1`,
      [booking.due],
    )
    expect(row).toEqual({
      source: 'worker',
      actor: 'system',
      job_id: JOB,
      party_size: 4,
      party_label: 'Ivan',
      status: 'finished',
      day: OLD_DAY,
    })
    // No Log entry names the member it took off.
    const named = await query(
      `select 1 from restro.log_entries where actor = $1 or details::text like $2`,
      [`staff:${staff.due}`, `%${staff.due}%`],
    )
    expect(named).toEqual([])

    // An active member, one archived 17 months ago and one a day short keep their name.
    for (const key of ['active', 'seventeen', 'dayBefore']) {
      expect(await madeBy(booking[key] ?? ''), key).toBe(staff[key])
    }

    // A repeat changes nothing.
    expect(await clearArchivedMakers(pool, { tenantId, now: NOW, jobId: JOB }, quiet)).toBe(0)
  })

  it('lets the member go with the service purge once nothing else names them', async () => {
    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts).toMatchObject({ staff_members: 1 })
    expect(await exists('staff_members', staff.due ?? '')).toBe(false)
    // A private note still holds its writer back.
    expect(await exists('staff_members', staff.noted ?? '')).toBe(true)
    // And the members whose name stayed are not erased either.
    for (const key of ['active', 'seventeen', 'dayBefore']) {
      expect(await exists('staff_members', staff[key] ?? ''), key).toBe(true)
    }
  })

  it('clears the member a day short once their day comes', async () => {
    const later = new Date(NOW.getTime() + DAY_MS)
    expect(await clearArchivedMakers(pool, { tenantId, now: later, jobId: JOB }, quiet)).toBe(1)
    expect(await madeBy(booking.dayBefore ?? '')).toBeNull()
    expect(await madeBy(booking.seventeen ?? '')).toBe(staff.seventeen)
    expect(await madeBy(booking.active ?? '')).toBe(staff.active)
  })
})
