// The migration that adds the organisation's roles (0093, D212), on a scratch database of its own:
// migrated to the one before, given the rows the changed tables hold today, then migrated through
// it. Every row must stay as it was, the new columns empty, and nothing is filled in: that is the
// conversion's (issue 1271). Before that it is tried once while somebody writes the Log, and must
// give up and change nothing. Skipped without a database.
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
const TAG = '0093_organization_roles'
const PROVENANCE = `'staff', 'system', 'jb_x'`

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-rol-'))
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

/** The database's own code for a failure; Drizzle wraps the error it came in. */
function postgresCodeOf(error: unknown): unknown {
  const { code, cause } = error as { code?: unknown; cause?: unknown }
  return code ?? (cause === undefined ? error : postgresCodeOf(cause))
}

describe.skipIf(!hasDatabase)("the migration of the organisation's roles (0093)", () => {
  const database = `restro_rol_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const before = migrationsFolder(false)
  const through = migrationsFolder(true)
  let admin: pg.Client
  let client: pg.Client
  let was: Record<string, unknown>
  let files: Record<string, unknown>
  /** What the first try answered, how long it waited, and whether it left a table behind. */
  let tried: { code: unknown; waited: number; roles: unknown }

  const migrateTo = (folder: string) =>
    migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })

  /** Every row of the changed tables, as JSON without the columns this migration adds. */
  async function rowsNow(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {}
    for (const table of ['auth_session', 'shared_devices', 'log_entries']) {
      const { rows } = await client.query(
        `select to_jsonb(t) - 'made_by' - 'role_id' - 'role_holder' as row from restro.${table} t order by t::text`,
      )
      out[table] = rows
    }
    return out
  }

  /** Each table's file on disk: a rewrite would give it another. */
  async function filesNow(): Promise<Record<string, unknown>> {
    const { rows } = await client.query(
      `select relname, relfilenode from pg_class
        where relnamespace = 'restro'::regnamespace
          and relname in ('auth_session', 'shared_devices', 'log_entries')`,
    )
    return Object.fromEntries(rows.map((row) => [row.relname, row.relfilenode]))
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
    await admin.connect()
    await admin.query(`create database ${database}`)
    const url = new URL(ownerDatabaseUrl())
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    await migrateTo(before)
    await client.query(`
      insert into restro.tenants (id, name) values ('tn_x', 'Club');
      insert into restro.venues (id, tenant_id, name, slug, public_id)
        values ('vn_x', 'tn_x', 'Club', 'main', 'abcdefghjkmn');
      insert into restro.auth_user (id, name, email) values ('user_x', 'Maria', 'maria@example.test');
      insert into restro.auth_session (id, expires_at, token, user_id)
        values ('session_x', now() + interval '1 day', 'token-x', 'user_x');
      insert into restro.staff_members (id, tenant_id, display_name, source, actor, job_id)
        values ('sm_x', 'tn_x', 'Maria', ${PROVENANCE});
      insert into restro.shared_devices (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
        values ('dv_x', 'tn_x', 'vn_x', 'Bar tablet', 'session_x', ${PROVENANCE});
      insert into restro.log_entries
        (tenant_id, venue_id, service_date, kind, retention, source, actor, job_id)
        select 'tn_x', 'vn_x', date '2026-10-22',
               case when n % 2 = 0 then 'role.changed' else 'sent_order.state' end,
               case when n % 2 = 0 then 'record' else 'night' end, ${PROVENANCE}
          from generate_series(1, 200) n;
    `)
    was = await rowsNow()
    files = await filesNow()
    const writer = new pg.Client({ connectionString: url.toString() })
    await writer.connect()
    try {
      await writer.query('begin')
      await writer.query('lock table restro.log_entries in row exclusive mode')
      const from = Date.now()
      const code = await migrateTo(through).then(() => null, postgresCodeOf)
      const { rows } = await client.query(`select to_regclass('restro.roles') as roles`)
      tried = { code, waited: Date.now() - from, roles: rows[0]?.roles }
    } finally {
      await writer.end()
    }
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

  it('gives up after a short wait when the Log is in use, and changes nothing', () => {
    expect(tried).toMatchObject({ code: '55P03', roles: null })
    expect(tried.waited).toBeGreaterThanOrEqual(1_900)
    expect(tried.waited).toBeLessThan(30_000)
  })

  it('keeps every row as it was and rewrites no table', async () => {
    expect(await rowsNow()).toEqual(was)
    expect(await filesNow()).toEqual(files)
  })

  it('leaves the new columns and tables empty', async () => {
    const { rows } = await client.query(`
      select (select made_by from restro.auth_session) as made_by,
             (select role_id from restro.shared_devices) as role_id,
             (select role_holder from restro.shared_devices) as role_holder,
             (select count(*)::int from restro.roles) as roles,
             (select count(*)::int from restro.role_assignments) as assignments`)
    expect(rows).toEqual([
      { made_by: null, role_id: null, role_holder: null, roles: 0, assignments: 0 },
    ])
  })

  it('lets a session say how it was made, in the ways there are', async () => {
    for (const way of ['password', 'passkey', 'tablet']) {
      await client.query('update restro.auth_session set made_by = $1', [way])
    }
    expect(
      await databaseError(client.query(`update restro.auth_session set made_by = 'letter'`)),
    ).toMatch(/auth_session_made_by/)
  })
})
