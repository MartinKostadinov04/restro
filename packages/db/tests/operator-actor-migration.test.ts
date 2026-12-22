// The migration that lets the menu's records name Restro's team (0090; D211, #1226), on a scratch
// database of its own: migrated to the one before, seeded with a row per checked column, then
// migrated through it. Both ways: `operator:<id>` is refused before and accepted after, and every
// other bad actor stays refused. The rows that stood keep their actor. Skipped without a database.
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { databaseError, hasDatabase, ownerDatabaseUrl } from './database'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
const TAG = '0090_operator_menu_actor'

/** The five checks, each with the column it holds. */
const CHECKS = [
  { table: 'field_values', column: 'actor', check: 'field_values_actor' },
  { table: 'events', column: 'actor', check: 'events_actor' },
  { table: 'snapshots', column: 'actor', check: 'snapshots_actor' },
  { table: 'snapshots', column: 'decided_by', check: 'snapshots_decided_by' },
  { table: 'design_styles', column: 'actor', check: 'design_styles_actor' },
] as const

const TEAM = 'operator:us_Team1'
/** Nobody any of the five may name. */
const BAD = [
  '',
  'operator',
  'operator:',
  'operator: us_Team1',
  'operator:_x',
  `operator:${'a'.repeat(129)}`,
  'operator:us_Team1\n',
  'Operator:us_Team1',
  ' operator:us_Team1',
  'operators:us_Team1',
  'restro:us_Team1',
  'staff:sm_x',
  'guest',
  'somebody@example.com',
]

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-opa-'))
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

describe.skipIf(!hasDatabase)('the menu records that can name Restro’s team (0090)', () => {
  const database = `restro_opa_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const before = migrationsFolder(false)
  const through = migrationsFolder(true)
  let admin: pg.Client
  let client: pg.Client
  const refusedBefore: string[] = []

  const migrateTo = (folder: string) =>
    migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })
  // The foreign keys and the append-only triggers are off (`replica`); checks always run.
  const setActor = (table: string, column: string, actor: string) =>
    client.query(`update restro.${table} set ${column} = $1`, [actor])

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
    const hash = 'a'.repeat(64)
    await client.query(
      `insert into restro.field_values
         (tenant_id, node_id, field_key, layer, scope, value, value_hash, source, actor, job_id, observed_at)
       values ('tn_x', 'nd_x', 'name', 'manual', 'master', '{"bg_BG":"x"}', $1, 'manual', 'user:us_x', 'jb_x', now())`,
      [hash],
    )
    await client.query(
      `insert into restro.events
         (tenant_id, node_id, field_key, layer, scope, new_value, source, actor, job_id, change_set_id)
       values ('tn_x', 'nd_x', 'name', 'manual', 'master', '{"bg_BG":"x"}', 'manual', 'system', 'jb_x', 'cs_x')`,
    )
    await client.query(
      `insert into restro.snapshots
         (id, tenant_id, menu_id, venue_id, version, hash, body, status, reason, actor, held_reason, decided_by, decided_at)
       values ('sn_x', 'tn_x', 'nd_x', 'vn_x', 1, $1, '{}', 'rejected', 'auto_sync', 'integration:in_x',
          '{}', 'user:us_x', now())`,
      [hash],
    )
    await client.query(
      `insert into restro.design_styles
         (id, tenant_id, name, style, style_values, layer, source, actor, job_id, change_set_id)
       values ('ds_x', 'tn_x', 'Night', 'basic', '{}', 'manual', 'manual', 'user:us_x', 'jb_x', 'cs_x')`,
    )
    for (const { table, column, check } of CHECKS) {
      if ((await databaseError(setActor(table, column, TEAM))).includes(check)) {
        refusedBefore.push(check)
      }
    }
    await migrateTo(through)
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    await admin?.query(`drop database if exists ${database}`)
    await admin?.end()
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  })

  it('refused the team in all five before', () => {
    expect(refusedBefore).toEqual(CHECKS.map(({ check }) => check))
  })

  it('leaves the rows that stood as they were', async () => {
    const { rows } = await client.query(
      `select (select actor from restro.field_values) as value, (select actor from restro.events) as event,
              (select actor from restro.snapshots) as snapshot, (select decided_by from restro.snapshots) as decided,
              (select actor from restro.design_styles) as style`,
    )
    expect(rows).toEqual([
      {
        value: 'user:us_x',
        event: 'system',
        snapshot: 'integration:in_x',
        decided: 'user:us_x',
        style: 'user:us_x',
      },
    ])
  })

  it.each(CHECKS)('$check refuses every other bad actor', async ({ table, column, check }) => {
    for (const actor of BAD) {
      expect(await databaseError(setActor(table, column, actor)), JSON.stringify(actor)).toContain(
        check,
      )
    }
  })

  it.each(CHECKS)('$check takes the team and everyone it took', async ({ table, column }) => {
    for (const actor of ['user:us_x', 'integration:in_x', TEAM]) {
      expect((await setActor(table, column, actor)).rowCount, actor).toBe(1)
    }
  })

  it('keeps `system` out of a saved Style, which only a person saves', async () => {
    expect(await databaseError(setActor('design_styles', 'actor', 'system'))).toContain(
      'design_styles_actor',
    )
  })
})
