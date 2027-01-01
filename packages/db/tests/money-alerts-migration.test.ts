// The migration that puts permissions in the roles Restro ships (0104; #1275), on a scratch
// database of its own: migrated to the one before, seeded with roles, then migrated through it.
// Which roles get which, where it stands in them, and that nothing else of a role changes. That a
// role made today holds the same is core's `conversion-sql.test.ts`. Skipped without a
// database.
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
const TAG = '0104_money_alerts'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-money-'))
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

/** The statements that change a role, as the file has them. */
const UPDATES = readFileSync(join(MIGRATIONS, `${TAG}.sql`), 'utf8')
  .split('--> statement-breakpoint')
  .filter((statement) => statement.trim().startsWith('UPDATE'))

describe.skipIf(!hasDatabase)('the money alerts and the shared tablet (0104)', () => {
  const database = `restro_money_${randomUUID().replaceAll('-', '').slice(0, 12)}`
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
  const MONEY = ['payments.todo_see', 'payments.dispute', 'records.log']
  const TABLET = ['calls.see', 'calls.push', 'bookings.see']
  const SHOWN = ['payments.todo_see', 'payments.see', 'records.night', 'records.past']
  const TABLETS = {
    some: ['records.past', 'calls.push', 'bookings.see', 'payments.see'],
    none: [] as string[],
    bare: ['records.night', 'songs.see'],
    all: ['records.past', 'records.night', 'payments.see', 'payments.todo_see', 'calls.push'],
    strange: ['calls.push', 'records.night', 'records.night', 'no.such_key'],
  }
  const role = (
    tenant: string,
    id: string,
    kind: string | null,
    {
      permissions = MONEY,
      edited = false,
      archived = false,
      venue = null as string | null,
      seen = 1,
    } = {},
  ) =>
    client.query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, edited_at, archived_at,
          source, actor, job_id)
       values ($1, $2, $7, $1, $3, $4, $8, case when $5 then now() end,
          case when $6 then now() end, 'restro', 'system', 'jb_x')`,
      [id, tenant, permissions, kind, edited, archived, venue, seen],
    )

  const roles = async () => {
    const found: Record<string, Record<string, unknown>> = {}
    for (const tenant of ['tn_x', 'tn_y', ...Object.keys(TABLETS).map((id) => `tn_${id}`)]) {
      await client.query("select set_config('app.tenant_id', $1, false)", [tenant])
      const { rows } = await client.query<Record<string, unknown> & { id: string }>(
        `select id, name, permissions, catalogue_seen, version, edited_at::text, archived_at::text,
                source, actor, job_id
           from restro.roles`,
      )
      for (const { id, ...row } of rows) found[id] = row
    }
    return found
  }
  let was: Awaited<ReturnType<typeof roles>>
  let now: Awaited<ReturnType<typeof roles>>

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
      const own = tenant.slice(3)
      await client.query('insert into restro.tenants (id, name) values ($1, $1)', [tenant])
      // Row-level security is forced on the owner too, so the seed names its organisation.
      await client.query("select set_config('app.tenant_id', $1, false)", [tenant])
      await client.query(
        'insert into restro.venues (id, tenant_id, name, slug, public_id) values ($1, $2, $1, $3, $4)',
        [`vn_${own}`, tenant, `venue-${own}`, `pub${own}00000000`],
      )
      await role(tenant, `rl_${own}Owner`, 'owner')
      await role(tenant, `rl_${own}Tablet`, 'shared_tablet', { permissions: TABLET })
    }
    const at = { venue: 'vn_x' }
    await client.query("select set_config('app.tenant_id', 'tn_x', false)")
    await role('tn_x', 'rl_xAdmin', 'admin', { seen: 2 })
    await role('tn_x', 'rl_xAdminGone', 'admin', { archived: true })
    await role('tn_x', 'rl_xVenueOwner', 'venue_owner', at)
    await role('tn_x', 'rl_xManager', 'manager', at)
    await role('tn_x', 'rl_xStaff', 'staff', { ...at, permissions: TABLET })
    await role('tn_x', 'rl_xMade', null, at)
    await client.query("select set_config('app.tenant_id', 'tn_y', false)")
    await role('tn_y', 'rl_yAdmin', 'admin', { edited: true })
    // Converted by hand already, and one that never held what the new one stands beside.
    await role('tn_y', 'rl_yDone', 'venue_owner', {
      venue: 'vn_y',
      permissions: ['payments.alerts', 'menu.see'],
    })
    await role('tn_y', 'rl_yBare', 'venue_owner', { permissions: ['menu.see'] })
    // A club has one such role: these stand for what its list may look like by then.
    for (const [id, permissions] of Object.entries(TABLETS)) {
      await client.query('insert into restro.tenants (id, name) values ($1, $1)', [`tn_${id}`])
      await client.query("select set_config('app.tenant_id', $1, false)", [`tn_${id}`])
      await role(`tn_${id}`, `rl_${id}`, 'shared_tablet', { permissions })
    }
    was = await roles()
    await client.query("select set_config('app.tenant_id', '', false)")
    await migrateTo(through)
    now = await roles()
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    await admin?.query(`drop database if exists ${database}`)
    await admin?.end()
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  }, 60_000)

  it('gives the money alerts to every owning role, an edited one too, in the list’s place', () => {
    const permissions = ['payments.todo_see', 'payments.dispute', 'payments.alerts', 'records.log']
    for (const id of ['rl_xOwner', 'rl_yOwner', 'rl_xAdmin', 'rl_xVenueOwner']) {
      expect(now[id], id).toEqual({ ...was[id], permissions, catalogue_seen: 3, version: 2 })
    }
    // What the club was last shown of the list stays as it was for a role it has changed.
    expect(now['rl_yAdmin']).toEqual({ ...was['rl_yAdmin'], permissions, version: 2 })
  })

  it('puts it last in a role that lacks the one it stands after', () => {
    expect(now['rl_yBare']?.['permissions']).toEqual(['menu.see', 'payments.alerts'])
  })

  it('gives the shared tablet what waits about money and the night, and no other role', () => {
    const permissions = ['calls.see', 'calls.push', ...SHOWN, 'bookings.see']
    for (const id of ['rl_xTablet', 'rl_yTablet']) {
      expect(now[id], id).toEqual({ ...was[id], permissions, version: 2 })
    }
  })

  it('adds to a tablet only what its role lacks, whatever order the role is in', () => {
    const expected = {
      some: [
        'records.past',
        'calls.push',
        'payments.todo_see',
        'records.night',
        'bookings.see',
        'payments.see',
      ],
      none: SHOWN,
      bare: ['records.night', 'songs.see', 'payments.todo_see', 'payments.see', 'records.past'],
      // Nothing to add: the row isn't touched, so its version stays.
      all: TABLETS.all,
      strange: [
        'calls.push',
        'payments.todo_see',
        'payments.see',
        'records.past',
        'records.night',
        'records.night',
        'no.such_key',
      ],
    }
    for (const [id, permissions] of Object.entries(expected)) {
      const version = id === 'all' ? 1 : 2
      expect(now[`rl_${id}`], id).toEqual({ ...was[`rl_${id}`], permissions, version })
    }
  })

  it('leaves every other role as it was: Manager, Staff, one the club made, one put away', () => {
    for (const id of ['rl_xManager', 'rl_xStaff', 'rl_xMade', 'rl_xAdminGone', 'rl_yDone']) {
      expect(now[id], id).toEqual(was[id])
    }
  })

  it('takes nothing from any role', () => {
    for (const [id, role] of Object.entries(was)) {
      expect(now[id]?.['permissions'], id).toEqual(
        expect.arrayContaining(role['permissions'] as string[]),
      )
    }
  })

  it('changes nothing when it runs again', async () => {
    expect(UPDATES).toHaveLength(2)
    await client.query('alter table restro.roles no force row level security')
    try {
      for (const statement of UPDATES) {
        expect((await client.query(statement)).rowCount).toBe(0)
      }
    } finally {
      await client.query('alter table restro.roles force row level security')
    }
    expect(await roles()).toEqual(now)
  })

  it('leaves row-level security forced on the roles', async () => {
    const { rows } = await client.query<{ relforcerowsecurity: boolean }>(
      `select relforcerowsecurity from pg_class
        where relnamespace = 'restro'::regnamespace and relname = 'roles' and relrowsecurity`,
    )
    expect(rows).toEqual([{ relforcerowsecurity: true }])
  })
})
