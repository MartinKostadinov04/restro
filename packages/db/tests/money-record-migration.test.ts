// Migration 0066 (#584, D136's money record) on a scratch database of its own: migrated to 0065 by
// the real migrator, seeded with reservations, then 0066 is applied. A prepayment already taken
// online comes out marked `online`; every other reservation has no method; every reservation's
// return is `none`; how the money came and whether it went back are refused without an amount, or
// outside their closed lists; row-level security stays forced.
//
// Rows are sorted in JavaScript on both sides, never by SQL `order by` (CLAUDE.md).
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, ownerDatabaseUrl, testId, testPublicId } from './database'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
const TAG = '0066_money_record'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before 0066, or, with `through`, 0066 too. */
function foldersBefore0066(through = false): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-0065-'))
  mkdirSync(join(folder, 'meta'))
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'))
  const entries = (journal as Journal).entries.filter((entry) =>
    through ? entry.tag <= TAG : entry.tag < TAG,
  )
  expect(entries.map((entry) => entry.idx)).toEqual([...Array(through ? 67 : 66).keys()])
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const entry of entries) {
    cpSync(join(MIGRATIONS, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`))
  }
  return folder
}

describe.skipIf(!hasDatabase)('migration 0066 (the money record on a reservation)', () => {
  const database = `restro_money_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const tenant = testId('tn')
  const venue = testId('vn')
  const taken = testId('rv')
  const held = testId('rv')
  const none = testId('rv')
  let admin: pg.Client
  let client: pg.Client
  let before: string
  let through: string

  const insertReservation = (
    id: string,
    prepay: { state: string; minor: number | null; paymentId: string | null },
  ) =>
    client.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          prepay_state, prepay_minor, prepay_currency, prepay_payment_id, source, actor, job_id)
       values ($1, $2, $3, '2030-01-05', '2030-01-05T20:00:00Z', 'booking', 'reserved', 4, 'Maria',
               $4, $5, $6, $7, 'restro', 'system', 'test-seed')`,
      [
        id,
        tenant,
        venue,
        prepay.state,
        prepay.minor,
        prepay.minor === null ? null : 'EUR',
        prepay.paymentId,
      ],
    )

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
    await admin.connect()
    await admin.query(`create database ${database}`)
    const url = new URL(ownerDatabaseUrl())
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    before = foldersBefore0066()
    await migrate(drizzle({ client }), {
      migrationsFolder: before,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })
    await client.query('insert into restro.tenants (id, name) values ($1, $2)', [tenant, 'Club'])
    await client.query(
      'insert into restro.venues (id, tenant_id, name, slug, public_id) values ($1, $2, $3, $4, $5)',
      [venue, tenant, 'Venue', 'venue', testPublicId()],
    )
    await insertReservation(taken, { state: 'taken', minor: 3000, paymentId: testId('py') })
    await insertReservation(held, { state: 'held', minor: 3000, paymentId: testId('py') })
    await insertReservation(none, { state: 'none', minor: null, paymentId: null })
    through = foldersBefore0066(true)
    await migrate(drizzle({ client }), {
      migrationsFolder: through,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })
  })

  afterAll(async () => {
    await client?.end()
    if (before) rmSync(before, { recursive: true, force: true })
    if (through) rmSync(through, { recursive: true, force: true })
    if (admin) {
      await admin.query(`drop database if exists ${database} with (force)`)
      await admin.end()
    }
  })

  it('marks a prepayment already taken online as online, and no other', async () => {
    const { rows } = await client.query<{ id: string; method: string | null; back: string }>(
      'select id, prepay_method as method, prepay_return as back from restro.reservations',
    )
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
    expect(byId[taken]).toEqual({ id: taken, method: 'online', back: 'none' })
    expect(byId[held]).toEqual({ id: held, method: null, back: 'none' })
    expect(byId[none]).toEqual({ id: none, method: null, back: 'none' })
  })

  it('refuses a method or a return without an amount', async () => {
    await expect(
      client.query(`update restro.reservations set prepay_method = 'cash' where id = $1`, [none]),
    ).rejects.toMatchObject({ constraint: 'reservations_prepay_method' })
    await expect(
      client.query(`update restro.reservations set prepay_return = 'kept' where id = $1`, [none]),
    ).rejects.toMatchObject({ constraint: 'reservations_prepay_return' })
  })

  it('takes only the closed lists', async () => {
    for (const method of ['cash', 'card', 'bank_transfer', 'online']) {
      await client.query('update restro.reservations set prepay_method = $2 where id = $1', [
        held,
        method,
      ])
    }
    for (const back of ['kept', 'to_give_back', 'given_back', 'none']) {
      await client.query('update restro.reservations set prepay_return = $2 where id = $1', [
        held,
        back,
      ])
    }
    await expect(
      client.query(`update restro.reservations set prepay_method = 'crypto' where id = $1`, [held]),
    ).rejects.toMatchObject({ constraint: 'reservations_prepay_method' })
    await expect(
      client.query(`update restro.reservations set prepay_return = 'lost' where id = $1`, [held]),
    ).rejects.toMatchObject({ constraint: 'reservations_prepay_return' })
  })

  it('leaves row-level security forced', async () => {
    const { rows } = await client.query<{ force: boolean; enabled: boolean }>(
      `select relforcerowsecurity as force, relrowsecurity as enabled
         from pg_class where oid = 'restro.reservations'::regclass`,
    )
    expect(rows[0]).toEqual({ force: true, enabled: true })
  })
})
