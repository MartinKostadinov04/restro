// The migration that joins an organisation's Staff and Manager roles nobody changed (the permissions
// plan, §7 step 8; #1278), on a scratch database of its own: migrated to the one before, given roles,
// people, tablets and a Log as they are stored then, then joined, and taken back by its own script.
// Skipped without a database.
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { shippedRole } from '../../access'
import { hasDatabase } from '../../apply/test-database'

const TAG = '0105_join_roles'
const DB = new URL('../../../../db/', import.meta.url)
const MIGRATIONS = fileURLToPath(new URL('migrations', DB))
const REVERSE = fileURLToPath(new URL(`migrations-reverse/${TAG}.down.sql`, DB))
const PROVENANCE = `'staff', 'user:user_x', 'jb_x'`

interface Journal {
  entries: { tag: string; when: number }[]
}
const journal = JSON.parse(
  readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as Journal
const AT = journal.entries.findIndex(({ tag }) => tag === TAG)

/** The first `count` migrations, in a folder of their own. */
function migrationsFolder(count: number): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-join-'))
  mkdirSync(join(folder, 'meta'))
  const entries = journal.entries.slice(0, count)
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const { tag } of entries) cpSync(join(MIGRATIONS, `${tag}.sql`), join(folder, `${tag}.sql`))
  return folder
}

const STAFF = shippedRole('staff').permissions
const MANAGER = shippedRole('manager').permissions
/** Staff as Restro shipped it once: nobody changed it, and it holds one thing less. */
const OLDER_STAFF = STAFF.slice(1)

/** venue, kind, permissions, edited, made on day. `vn_z` is another organisation's. */
const ROLES = [
  ['rl_ownerA', 'vn_a', 'venue_owner', shippedRole('venue_owner').permissions, false, 1],
  ['rl_staffA', 'vn_a', 'staff', STAFF, false, 2],
  // The same permissions in another order are the same.
  ['rl_staffB', 'vn_b', 'staff', [...STAFF].reverse(), false, 1],
  ['rl_staffC', 'vn_c', 'staff', [...STAFF, 'songs.see'], true, 1],
  ['rl_staffD', 'vn_d', 'staff', OLDER_STAFF, false, 1],
  // The venue was deleted: its role goes along, and weighs nothing.
  ['rl_staffE', 'vn_e', 'staff', OLDER_STAFF, false, 1],
  ['rl_managerA', 'vn_a', 'manager', MANAGER, false, 3],
  ['rl_managerB', 'vn_b', 'manager', MANAGER, true, 1],
  ['rl_managerC', 'vn_c', 'manager', MANAGER, false, 4],
  ['rl_dj', 'vn_a', null, ['songs.see'], false, 1],
  ['rl_staffZ', 'vn_z', 'staff', STAFF, false, 1],
] as const

describe.skipIf(!hasDatabase)('joining the Staff and Manager roles nobody changed', () => {
  const database = `restro_join_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const folders: string[] = []
  let admin: pg.Client
  let client: pg.Client

  const migrateTo = async (count: number) => {
    const folder = migrationsFolder(count)
    folders.push(folder)
    await migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })
  }
  const rows = async (query: string): Promise<Record<string, unknown>[]> =>
    (await client.query<Record<string, unknown>>(query)).rows

  /** What every person holds at every place, and every tablet: nothing of which role it is. */
  const holdings = () =>
    rows(`
      select ra.staff_member_id as who, coalesce(ra.venue_id, 'everywhere') as at, r.kind,
        array(select distinct p from unnest(r.permissions) p order by 1) as holds
        from restro.role_assignments ra join restro.roles r on r.id = ra.role_id
        where ra.ended_at is null
      union all
      select sd.id, sd.venue_id, r.kind,
        array(select distinct p from unnest(r.permissions) p order by 1)
        from restro.shared_devices sd join restro.roles r on r.id = sd.role_id
        where sd.revoked_at is null
      order by 1, 2, 3, 4`)
  const roleRows = () =>
    rows(`select id, venue_id, name, kind from restro.roles
           where archived_at is null order by id`)

  beforeAll(async () => {
    const owner = process.env.DATABASE_URL_OWNER ?? ''
    admin = new pg.Client({ connectionString: owner })
    await admin.connect()
    await admin.query(`create database ${database}`)
    const url = new URL(owner)
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    await migrateTo(AT)
    await client.query(`
      insert into restro.tenants (id, name) values ('tn_x', 'Club'), ('tn_z', 'Other');
      insert into restro.venues (id, tenant_id, name, slug, public_id, archived_at) values
        ('vn_a', 'tn_x', 'Club A', 'a', 'abcdefghjkma', null),
        ('vn_b', 'tn_x', 'Club B', 'b', 'abcdefghjkmb', null),
        ('vn_c', 'tn_x', '  ${'Ц'.repeat(130)}', 'c', 'abcdefghjkmc', null),
        ('vn_d', 'tn_x', 'Club D', 'd', 'abcdefghjkmd', null),
        ('vn_e', 'tn_x', 'Club E', 'e', 'abcdefghjkme', now()),
        ('vn_z', 'tn_z', 'Club Z', 'z', 'abcdefghjkmz', null);
      insert into restro.auth_user (id, name, email)
        select 'user_' || who, who, who || '@example.test'
          from unnest(array['boss', 'left', 'team', 'tablet']) as who;
      insert into restro.auth_session (id, expires_at, token, user_id)
        select 'session_' || n, now() + interval '1 day', 'token-' || n, 'user_tablet'
          from generate_series(1, 2) n;
    `)
    for (const [id, venueId, kind, permissions, edited, day] of ROLES) {
      await client.query(
        `insert into restro.roles
          (id, tenant_id, venue_id, name, permissions, kind, edited_at, catalogue_seen, created_at,
           source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, 1, $8, ${PROVENANCE})`,
        [
          id,
          venueId === 'vn_z' ? 'tn_z' : 'tn_x',
          venueId,
          kind === null ? 'DJ' : shippedRole(kind).name,
          [...permissions],
          kind,
          edited ? new Date('2026-12-20T10:00:00Z') : null,
          new Date(`2026-11-0${String(day)}T10:00:00Z`),
        ],
      )
    }
    const pin = (n: number) => `'${String(n).repeat(64)}', 'sealed', '2026-12-01T10:00:00Z'`
    await client.query(`
      insert into restro.staff_members
        (id, tenant_id, display_name, user_id, archived_at, pin_hmac, pin_sealed, pin_set_at,
         source, actor, job_id) values
        ('sm_boss', 'tn_x', 'Boss', 'user_boss', null, ${pin(1)}, ${PROVENANCE}),
        ('sm_left', 'tn_x', 'Left', 'user_left', now(), null, null, null, ${PROVENANCE}),
        ('sm_both', 'tn_x', 'Both', null, null, ${pin(2)}, ${PROVENANCE}),
        ('sm_apart', 'tn_x', 'Apart', null, null, ${pin(3)}, ${PROVENANCE}),
        ('sm_none', 'tn_x', 'No PIN', null, null, null, null, null, ${PROVENANCE}),
        ('sm_z', 'tn_z', 'Z', null, null, ${pin(4)}, ${PROVENANCE});
      insert into restro.role_assignments
        (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, ended_at,
         source, actor, job_id) values
        ('ra_1', 'tn_x', 'sm_boss', 'rl_ownerA', 'any', 'vn_a', null, ${PROVENANCE}),
        ('ra_2', 'tn_x', 'sm_boss', 'rl_managerB', 'any', 'vn_b', null, ${PROVENANCE}),
        ('ra_3', 'tn_x', 'sm_both', 'rl_staffA', 'any', 'vn_a', null, ${PROVENANCE}),
        ('ra_4', 'tn_x', 'sm_both', 'rl_dj', 'any', 'vn_a', null, ${PROVENANCE}),
        ('ra_5', 'tn_x', 'sm_both', 'rl_staffB', 'any', 'vn_b', null, ${PROVENANCE}),
        ('ra_6', 'tn_x', 'sm_both', 'rl_managerC', 'any', 'vn_c', null, ${PROVENANCE}),
        ('ra_7', 'tn_x', 'sm_apart', 'rl_staffC', 'any', 'vn_c', null, ${PROVENANCE}),
        ('ra_8', 'tn_x', 'sm_apart', 'rl_staffD', 'any', 'vn_d', null, ${PROVENANCE}),
        ('ra_9', 'tn_x', 'sm_apart', 'rl_staffA', 'any', 'vn_a', now(), ${PROVENANCE}),
        ('ra_10', 'tn_x', 'sm_none', 'rl_staffB', 'any', 'vn_b', null, ${PROVENANCE}),
        ('ra_11', 'tn_x', 'sm_none', 'rl_staffE', 'any', 'vn_e', null, ${PROVENANCE}),
        ('ra_12', 'tn_z', 'sm_z', 'rl_staffZ', 'any', 'vn_z', null, ${PROVENANCE});
      insert into restro.shared_devices
        (id, tenant_id, venue_id, name, session_id, role_id, role_holder, revoked_at,
         source, actor, job_id) values
        ('dv_a', 'tn_x', 'vn_a', 'Bar', 'session_1', 'rl_staffA', 'any', null, ${PROVENANCE}),
        ('dv_b', 'tn_x', 'vn_b', 'Old bar', 'session_2', 'rl_staffB', 'any', now(), ${PROVENANCE});
    `)
    const shown = async (actor: string, venueId: string, day: string, details: unknown) =>
      client.query(
        `insert into restro.log_entries
          (tenant_id, venue_id, at, service_date, kind, retention, details, source, actor, job_id)
         values ('tn_x', $1, $2, $3, 'pin.revealed', 'record', $4, 'staff', $5, 'jb_x')`,
        [venueId, `${day}T20:00:00Z`, day, JSON.stringify(details), actor],
      )
    // Before the PIN they have now, and by Restro's team: neither counts.
    await shown('user:user_boss', 'vn_b', '2026-11-30', { count: 1, staffMemberId: 'sm_both' })
    await shown('operator:user_team', 'vn_a', '2026-12-02', { count: 1, staffMemberId: 'sm_both' })
    // One person by name, twice; themselves; a whole team; and by somebody who has left.
    await shown('user:user_boss', 'vn_a', '2026-12-03', { count: 1, staffMemberId: 'sm_both' })
    await shown('user:user_boss', 'vn_a', '2026-12-04', { count: 1, staffMemberId: 'sm_both' })
    await shown('user:user_boss', 'vn_a', '2026-12-04', { count: 1, staffMemberId: 'sm_boss' })
    await shown('user:user_left', 'vn_b', '2026-12-05', { count: 3 })
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`)
      await admin.end()
    }
    for (const folder of folders) rmSync(folder, { recursive: true, force: true })
  }, 60_000)

  it('leaves every person and every tablet what they held, at every venue', async () => {
    const before = await holdings()
    expect(before.length).toBeGreaterThan(10)
    await migrateTo(AT + 1)
    expect(await holdings()).toEqual(before)
  })

  it('leaves one Staff and one Manager role, and the changed ones apart under their venue’s name', async () => {
    const own = (name: string, venue: string) => `${name} (${venue})`
    expect(await roleRows()).toEqual(
      [
        {
          id: 'rl_ownerA',
          venue_id: 'vn_a',
          name: shippedRole('venue_owner').name,
          kind: 'venue_owner',
        },
        { id: 'rl_staffB', venue_id: null, name: 'Staff', kind: 'staff' },
        { id: 'rl_staffC', venue_id: 'vn_c', name: own('Staff', 'Ц'.repeat(100)), kind: 'staff' },
        { id: 'rl_staffD', venue_id: 'vn_d', name: own('Staff', 'Club D'), kind: 'staff' },
        { id: 'rl_staffE', venue_id: 'vn_e', name: own('Staff', 'Club E'), kind: 'staff' },
        { id: 'rl_managerA', venue_id: null, name: 'Manager', kind: 'manager' },
        { id: 'rl_managerB', venue_id: 'vn_b', name: own('Manager', 'Club B'), kind: 'manager' },
        { id: 'rl_dj', venue_id: 'vn_a', name: 'DJ', kind: null },
        { id: 'rl_staffZ', venue_id: null, name: 'Staff', kind: 'staff' },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    )
    // Roles that ended keep the role they were.
    expect(await rows(`select role_id from restro.role_assignments where id = 'ra_9'`)).toEqual([
      { role_id: 'rl_staffA' },
    ])
  })

  it('marks who has been shown each PIN people have now', async () => {
    expect(await rows('select id, pin_seen_by from restro.staff_members order by id')).toEqual([
      { id: 'sm_apart', pin_seen_by: [] },
      { id: 'sm_boss', pin_seen_by: ['gone'] },
      { id: 'sm_both', pin_seen_by: ['gone', 'sm_boss'] },
      { id: 'sm_left', pin_seen_by: [] },
      { id: 'sm_none', pin_seen_by: [] },
      { id: 'sm_z', pin_seen_by: [] },
    ])
  })

  it('leaves row level security forced as it was', async () => {
    expect(
      await rows(`select relname from pg_class c
        where relnamespace = 'restro'::regnamespace and relkind = 'r' and relrowsecurity
          and not relforcerowsecurity`),
    ).toEqual([])
  })

  it('goes back with everybody holding the same, each venue with roles of its own', async () => {
    // Since then somebody got the joined role for the whole organisation, and it was changed.
    await client.query(`
      insert into restro.role_assignments
        (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, source, actor, job_id)
        values ('ra_20', 'tn_x', 'sm_none', 'rl_staffB', 'any', null, ${PROVENANCE});
      update restro.roles set permissions = permissions || '{songs.see}', edited_at = now()
        where id = 'rl_staffB';`)
    const before = await holdings()
    await client.query('begin')
    for (const statement of readFileSync(REVERSE, 'utf8').split('--> statement-breakpoint')) {
      await client.query(statement)
    }
    await client.query('commit')
    const kindless = (list: Record<string, unknown>[]) => list.map(({ kind: _, ...rest }) => rest)
    expect(kindless(await holdings())).toEqual(kindless(before))
    expect(
      await rows(`select id, venue_id from restro.roles
        where kind in ('staff', 'manager') and venue_id is null and archived_at is null`),
    ).toEqual([])
    expect(
      await rows(`select venue_id, count(*)::int as n from restro.roles
        where kind = 'staff' and archived_at is null group by 1 having count(*) > 1`),
    ).toEqual([])
    expect(await rows(`select name from restro.roles where id = 'rl_staffC'`)).toEqual([
      { name: 'Staff' },
    ])
    // And forwards again.
    await migrateTo(AT + 1)
    expect(kindless(await holdings())).toEqual(kindless(before))
  })
})
