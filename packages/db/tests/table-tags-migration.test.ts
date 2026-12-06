// The migration that gives every table a tag (#959, D194 §2, §5, D195), on a scratch database of
// its own: migrated to the one before, seeded with the tables of a POS venue and of a hand-made
// one as they stood then, then migrated through it. A payment table must become Payment, a table
// with a code Guest, a POS table without a code Not assigned (without the New badge), and every
// table of a hand-made venue Guest; `is_payment_table` then follows the tag, and only a Guest
// table may hold a code. Skipped without a database.
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, ownerDatabaseUrl } from './database'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
const TAG = '0079_table_tags'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-ttg-'))
  mkdirSync(join(folder, 'meta'))
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
  ) as Journal
  const entries = journal.entries.filter((entry) => (through ? entry.tag <= TAG : entry.tag < TAG))
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const entry of entries) {
    cpSync(join(MIGRATIONS, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`))
  }
  return folder
}

describe.skipIf(!hasDatabase)('the table tags migration (#959)', () => {
  const database = `restro_ttg_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const before = migrationsFolder(false)
  const through = migrationsFolder(true)
  let admin: pg.Client
  let client: pg.Client

  const migrateTo = (folder: string) =>
    migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })

  /** A table as the owner wrote one before the tags (the foreign keys are off: only the data is under test). */
  const insertOldTable = (
    id: string,
    venueId: string,
    table: { payment?: boolean; code?: string },
  ) =>
    client.query(
      `insert into restro.tables
         (id, tenant_id, venue_id, area_id, number, sort_key, hidden, is_payment_table,
          qr_code_hash, qr_code_sealed)
       values ($1, 'org_x', $2, 'ar_x', $1, 'a0', $3, $3, $4, case when $4::text is not null then 'rs1.x' end)`,
      [id, venueId, table.payment ?? false, table.code ?? null],
    )

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
    await admin.connect()
    await admin.query(`create database ${database}`)
    const url = new URL(ownerDatabaseUrl())
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    await migrateTo(before)
    await client.query('set session_replication_role = replica')
    // vn_pos is served by a till venue; vn_hand is not (a hand-made venue).
    await client.query(
      `insert into restro.barsy_venues (tenant_id, integration_id, bid, name, venue_id)
       values ('org_x', 'in_x', 1, 'Till venue', 'vn_pos')`,
    )
    await insertOldTable('tb_POSPAY', 'vn_pos', { payment: true })
    await insertOldTable('tb_POSCODE', 'vn_pos', { code: 'a'.repeat(64) })
    await insertOldTable('tb_POSPLAIN', 'vn_pos', {})
    await insertOldTable('tb_HANDCODE', 'vn_hand', { code: 'b'.repeat(64) })
    await insertOldTable('tb_HANDPLAIN', 'vn_hand', {})
    await migrateTo(through)
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`)
      await admin.end()
    }
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  }, 60_000)

  it('tags the tables that were there: Payment, Guest with a code, Not assigned on a POS venue, Guest on a hand-made one', async () => {
    const { rows } = await client.query<{
      id: string
      tag: string
      is_new: boolean
      is_payment_table: boolean
    }>('select id, tag, is_new, is_payment_table from restro.tables order by id collate "C"')
    expect(rows).toEqual([
      { id: 'tb_HANDCODE', tag: 'guest', is_new: false, is_payment_table: false },
      { id: 'tb_HANDPLAIN', tag: 'guest', is_new: false, is_payment_table: false },
      { id: 'tb_POSCODE', tag: 'guest', is_new: false, is_payment_table: false },
      { id: 'tb_POSPAY', tag: 'payment', is_new: false, is_payment_table: true },
      { id: 'tb_POSPLAIN', tag: 'not_assigned', is_new: false, is_payment_table: false },
    ])
  })

  it('derives is_payment_table from the tag and lets only a Guest table hold a code', async () => {
    await client.query(`update restro.tables set tag = 'payment' where id = 'tb_POSPLAIN'`)
    const { rows } = await client.query<{ is_payment_table: boolean }>(
      `select is_payment_table from restro.tables where id = 'tb_POSPLAIN'`,
    )
    expect(rows).toEqual([{ is_payment_table: true }])
    await expect(
      client.query(`update restro.tables set is_payment_table = false where id = 'tb_POSPLAIN'`),
    ).rejects.toThrow(/is_payment_table/)
    await expect(
      client.query(`update restro.tables set tag = 'not_assigned' where id = 'tb_POSCODE'`),
    ).rejects.toThrow(/tables_tag_code_guest_only/)
    await expect(
      client.query(`update restro.tables set tag = 'bar' where id = 'tb_HANDPLAIN'`),
    ).rejects.toThrow(/tables_tag/)
  })

  it('adds the places columns a gone table is counted by, empty (D195)', async () => {
    const { rows } = await client.query<{ column_name: string; is_nullable: string }>(
      `select column_name, is_nullable from information_schema.columns
        where table_schema = 'restro' and table_name = 'places'
          and column_name in ('missing_since', 'missing_reads', 'payment_flag')
        order by column_name collate "C"`,
    )
    expect(rows).toEqual([
      { column_name: 'missing_reads', is_nullable: 'NO' },
      { column_name: 'missing_since', is_nullable: 'YES' },
      { column_name: 'payment_flag', is_nullable: 'YES' },
    ])
  })
})
