// The migration that brings a venue's attributes (0103; #1447), on a scratch database of its own:
// migrated to the one before, seeded with roles, then migrated through it. Which roles get the
// permission to change the list, and where it stands in them. Skipped without a database.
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
const TAG = '0103_attributes'
const KEY = 'menu.attributes_edit'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-attr-'))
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

describe.skipIf(!hasDatabase)('the permission for the list of attributes (0103)', () => {
  const database = `restro_attr_${randomUUID().replaceAll('-', '').slice(0, 12)}`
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
  const LIST = ['menu.see', 'menu.tags_edit', 'menu.fill_from_file']
  const role = (
    tenant: string,
    id: string,
    kind: string | null,
    { permissions = LIST, edited = false, archived = false } = {},
  ) =>
    client.query(
      `insert into restro.roles
         (id, tenant_id, name, permissions, kind, catalogue_seen, edited_at, archived_at,
          source, actor, job_id)
       values ($1, $2, $1, $3, $4, 1, case when $5 then now() end, case when $6 then now() end,
          'restro', 'system', 'jb_x')`,
      [id, tenant, permissions, kind, edited, archived],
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
    for (const tenant of ['tn_x', 'tn_y']) {
      await client.query('insert into restro.tenants (id, name) values ($1, $1)', [tenant])
      // Row-level security is forced on the owner too, so the seed names its organisation.
      await client.query("select set_config('app.tenant_id', $1, false)", [tenant])
      await role(tenant, `rl_${tenant.slice(3)}Owner`, 'owner')
      await role(tenant, `rl_${tenant.slice(3)}Admin`, 'admin', { edited: tenant === 'tn_y' })
    }
    await client.query("select set_config('app.tenant_id', 'tn_x', false)")
    await role('tn_x', 'rl_xGone', 'admin', { archived: true })
    await role('tn_x', 'rl_xTablet', 'shared_tablet')
    await role('tn_x', 'rl_xMade', null)
    await client.query("select set_config('app.tenant_id', '', false)")
    await migrateTo(through)
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    await admin?.query(`drop database if exists ${database}`)
    await admin?.end()
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  }, 60_000)

  const roles = async () => {
    const found = new Map<string, Record<string, unknown>>()
    for (const tenant of ['tn_x', 'tn_y']) {
      await client.query("select set_config('app.tenant_id', $1, false)", [tenant])
      const { rows } = await client.query<Record<string, unknown> & { id: string }>(
        'select id, permissions, catalogue_seen, version, edited_at from restro.roles',
      )
      for (const row of rows) found.set(row.id, row)
    }
    return found
  }

  it('is in the Owner and Admin roles as Restro ships them, right after the list of tags', async () => {
    const all = await roles()
    for (const id of ['rl_xOwner', 'rl_xAdmin', 'rl_yOwner']) {
      expect(all.get(id), id).toMatchObject({
        permissions: ['menu.see', 'menu.tags_edit', KEY, 'menu.fill_from_file'],
        catalogue_seen: 2,
        version: 2,
        edited_at: null,
      })
    }
  })

  it('is in no role a club changed, made or put away, and in no tablet’s', async () => {
    const all = await roles()
    for (const id of ['rl_yAdmin', 'rl_xGone', 'rl_xTablet', 'rl_xMade']) {
      expect(all.get(id), id).toMatchObject({ permissions: LIST, catalogue_seen: 1, version: 1 })
    }
  })

  it('leaves row-level security forced on the roles and on both new tables', async () => {
    const { rows } = await client.query<{ relname: string }>(
      `select relname from pg_class
       where relnamespace = 'restro'::regnamespace and relrowsecurity and relforcerowsecurity
         and relname in ('roles', 'attributes', 'option_headings')`,
    )
    expect(rows.map((row) => row.relname).sort()).toEqual([
      'attributes',
      'option_headings',
      'roles',
    ])
  })
})
