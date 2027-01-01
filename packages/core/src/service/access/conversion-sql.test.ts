// The migration that moves the venues' roles to the organisation's (the permissions plan, §7), on a
// scratch database of its own: migrated to the one before, given roles, people and tablets as they
// are stored today, then converted, and taken back by its own script. What each role must hold
// afterwards comes from `newPermissionsOfRole`, over random sets of ticks. Skipped without a
// database. It goes with `convert.ts` in step 8.
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import fc from 'fast-check'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { PERMISSION_LIST, type ShippedRole, shippedRole } from '../../access'
import { appDatabaseUrl, hasDatabase } from '../../apply/test-database'
import {
  DEFAULT_ROLE_PERMISSIONS,
  type DefaultRoleKind,
  grantedPermissions,
  PERMISSIONS,
  type Permission,
} from '../permissions'
import { CONVERSION_CHECK_SQL, CONVERSION_SQL } from './conversion-sql'
import { newPermissionsOfRole, oldPermissionsOfRole } from './convert'

const DB = new URL('../../../../db/', import.meta.url)
const MIGRATIONS = fileURLToPath(new URL('migrations', DB))
const REVERSE = fileURLToPath(new URL('migrations-reverse/0100_move_roles.down.sql', DB))
const PROVENANCE = `'staff', 'user:user_x', 'jb_x'`

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

const journal = JSON.parse(
  readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as Journal

/** The migration that holds the generated text; its number is no concern of this test. */
const TAG = readdirSync(MIGRATIONS)
  .filter((file) => file.endsWith('.sql'))
  .find((file) => readFileSync(join(MIGRATIONS, file), 'utf8').includes(CONVERSION_SQL))
  ?.replace(/\.sql$/, '')

function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-conversion-'))
  mkdirSync(join(folder, 'meta'))
  const at = journal.entries.findIndex((entry) => entry.tag === TAG)
  const entries = journal.entries.slice(0, through ? at + 1 : at)
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const { tag } of entries) cpSync(join(MIGRATIONS, `${tag}.sql`), join(folder, `${tag}.sql`))
  return folder
}

/** What a venue's role held before the conversion: the code's own set for one nobody had edited. */
function heldBefore(kind: DefaultRoleKind | null, stored: unknown, known: unknown): Permission[] {
  if (kind === 'owner') return [...PERMISSIONS]
  return grantedPermissions(
    kind !== null && !Array.isArray(known) ? DEFAULT_ROLE_PERMISSIONS[kind] : stored,
  )
}

function messageOf(error: unknown): string {
  const { message, cause } = error as { message: string; cause?: unknown }
  return cause === undefined ? message : messageOf(cause)
}

const codeOf = (error: unknown): unknown => {
  const { code, cause } = error as { code?: unknown; cause?: unknown }
  return code ?? (cause === undefined ? undefined : codeOf(cause))
}

it('is what the migration holds, word for word', () => {
  expect(TAG).toBeDefined()
  const file = readFileSync(join(MIGRATIONS, `${TAG}.sql`), 'utf8')
  expect(file).toContain(CONVERSION_CHECK_SQL)
  expect(file.trimEnd().endsWith(CONVERSION_SQL)).toBe(true)
})

it('is what its way back forgets in the journal', () => {
  const when = journal.entries.find((entry) => entry.tag === TAG)?.when
  expect(readFileSync(REVERSE, 'utf8')).toContain(`created_at = ${String(when)};`)
})

interface OldRole {
  readonly id: string
  readonly venue: string
  readonly kind: 'staff' | 'manager' | 'owner' | null
  readonly permissions: readonly string[]
  readonly known: readonly string[] | null
  readonly archived: boolean
}

const allowed = (held: readonly string[]) =>
  !held.includes('reservations.manage') || held.includes('reservations.tonight')

/** Sets of ticks: every single one, everything but one, and random ones; the same at every run. */
const SETS: readonly (readonly Permission[])[] = [
  [],
  ...PERMISSIONS.map((key) => [key]),
  ...PERMISSIONS.map((key) => PERMISSIONS.filter((other) => other !== key)),
  ['songs.queue', 'ordering.pause'],
  [...DEFAULT_ROLE_PERMISSIONS.staff, 'songs.queue'],
  ...fc.sample(fc.subarray([...PERMISSIONS]), { numRuns: 200, seed: 1271 }),
]

const ROLES: readonly OldRole[] = [
  {
    id: 'rl_owner',
    venue: 'vn_x',
    kind: 'owner',
    permissions: ['night.view'],
    known: null,
    archived: false,
  },
  {
    id: 'rl_manager',
    venue: 'vn_x',
    kind: 'manager',
    permissions: [],
    known: null,
    archived: false,
  },
  { id: 'rl_staff', venue: 'vn_x', kind: 'staff', permissions: [], known: null, archived: false },
  // Edited shipped roles, one of them with a tick the code no longer knows.
  {
    id: 'rl_manager2',
    venue: 'vn_y',
    kind: 'manager',
    permissions: ['log.view', 'ordering.pause', 'gone.long_ago', 'settings.codes'],
    known: [...PERMISSIONS],
    archived: false,
  },
  {
    id: 'rl_staff2',
    venue: 'vn_y',
    kind: 'staff',
    permissions: [],
    known: [...PERMISSIONS],
    archived: false,
  },
  ...SETS.map((permissions, at) => ({
    id: `rl_set${String(at)}`,
    venue: 'vn_x',
    kind: null,
    permissions,
    known: null,
    // The case the migration refuses is converted too when nobody can hold the role any more.
    archived: !allowed(permissions),
  })),
]

describe.skipIf(!hasDatabase)('the conversion of the roles', () => {
  const database = `restro_conv_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  let before: string
  let through: string
  let admin: pg.Client
  let client: pg.Client
  let url: URL

  const migrateTo = (folder: string) =>
    migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })

  const rows = async (query: string): Promise<Record<string, unknown>[]> =>
    (await client.query<Record<string, unknown>>(query)).rows

  /** Every row the conversion could touch, the old tables' rights with them. */
  async function everything(): Promise<unknown> {
    const out: Record<string, unknown> = {}
    for (const table of [
      'venue_roles',
      'staff_assignments',
      'staff_members',
      'shared_devices',
      'auth_member',
      'roles',
      'role_assignments',
    ]) {
      out[table] = await rows(`select to_jsonb(t) as row from restro.${table} t order by t::text`)
    }
    out['rights'] = await rows(
      `select table_name, privilege_type from information_schema.role_table_grants
        where grantee = 'restro_app' and table_name in ('venue_roles', 'staff_assignments')
        order by 1, 2`,
    )
    out['forced'] = await rows(
      `select relname, relforcerowsecurity from pg_class
        where relnamespace = 'restro'::regnamespace and relkind = 'r' order by 1`,
    )
    return out
  }

  /** The script as somebody runs it by hand: all of it in one transaction. */
  async function goBack(): Promise<void> {
    await client.query('begin')
    for (const statement of readFileSync(REVERSE, 'utf8').split('--> statement-breakpoint')) {
      await client.query(statement)
    }
    await client.query('commit')
  }

  beforeAll(async () => {
    before = migrationsFolder(false)
    through = migrationsFolder(true)
    const owner = process.env.DATABASE_URL_OWNER ?? ''
    admin = new pg.Client({ connectionString: owner })
    await admin.connect()
    await admin.query(`create database ${database}`)
    url = new URL(owner)
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    await migrateTo(before)
    // What `pnpm db:roles` gives the app on these tables today.
    await client.query(`
      grant usage on schema restro to restro_app;
      grant select, insert, update on restro.venue_roles, restro.staff_assignments to restro_app;
      insert into restro.tenants (id, name) values ('tn_x', 'Club'), ('tn_y', 'Other');
      insert into restro.auth_organization (id, name, slug, created_at)
        values ('tn_x', 'Club', 'club', now()), ('tn_y', 'Other', 'other', now());
      insert into restro.venues (id, tenant_id, name, slug, public_id) values
        ('vn_x', 'tn_x', 'Club X', 'x', 'abcdefghjkmn'),
        ('vn_y', 'tn_x', '${'Y'.repeat(130)}', 'y', 'abcdefghjkmp'),
        ('vn_z', 'tn_y', 'Club Z', 'z', 'abcdefghjkmq');
      insert into restro.auth_user (id, name, email)
        select 'user_' || who, case when who = 'blank' then '  ' else who end, who || '@example.test'
          from unnest(array['owner', 'both', 'admin', 'manager', 'gone', 'left', 'tablet',
                            'other', 'team', 'blank']) as who;
      insert into restro.auth_member (id, organization_id, user_id, role, created_at) values
        ('am_1', 'tn_x', 'user_owner', 'owner', now()),
        ('am_2', 'tn_x', 'user_both', 'member, Owner', now()),
        ('am_3', 'tn_x', 'user_admin', 'admin', now()),
        ('am_4', 'tn_x', 'user_manager', 'member', now()),
        ('am_5', 'tn_x', 'user_gone', 'owner', now()),
        ('am_6', 'tn_x', 'user_left', 'left', now()),
        ('am_7', 'tn_x', 'user_tablet', 'member', now()),
        ('am_8', 'tn_y', 'user_other', 'owner', now()),
        ('am_9', 'tn_y', 'user_blank', 'admin', now());
      insert into restro.staff_members
        (id, tenant_id, display_name, user_id, archived_at, source, actor, job_id) values
        ('sm_admin', 'tn_x', 'The admin', 'user_admin', null, ${PROVENANCE}),
        ('sm_manager', 'tn_x', 'The manager', 'user_manager', null, ${PROVENANCE}),
        ('sm_gone', 'tn_x', 'An owner removed once', 'user_gone', now(), ${PROVENANCE}),
        ('sm_left', 'tn_x', 'Somebody who left', 'user_left', now(), ${PROVENANCE}),
        ('sm_pin', 'tn_x', 'Only a PIN', null, null, ${PROVENANCE});
      insert into restro.auth_session (id, expires_at, token, user_id)
        select 'session_' || n, now() + interval '1 day', 'token-' || n, 'user_tablet'
          from generate_series(1, 2) n;
      insert into restro.shared_devices
        (id, tenant_id, venue_id, name, session_id, revoked_at, source, actor, job_id) values
        ('dv_live', 'tn_x', 'vn_x', 'Bar tablet', 'session_1', null, ${PROVENANCE}),
        ('dv_ended', 'tn_x', 'vn_x', 'Old tablet', 'session_2', now(), ${PROVENANCE});
    `)
    for (const role of ROLES) {
      await client.query(
        `insert into restro.venue_roles
          (id, tenant_id, venue_id, name, permissions, known_permissions, default_kind, archived_at,
           source, actor, job_id, created_at, updated_at)
         values ($1, 'tn_x', $2, $1, $3, $4, $5, $6, ${PROVENANCE},
                 '2026-11-01T10:00:00Z', '2026-11-02T10:00:00Z')`,
        [
          role.id,
          role.venue,
          JSON.stringify(role.permissions),
          role.known === null ? null : JSON.stringify(role.known),
          role.kind,
          role.archived ? '2026-11-02T10:00:00Z' : null,
        ],
      )
    }
    await client.query(`
      insert into restro.staff_assignments
        (tenant_id, staff_member_id, venue_id, role_id, ended_at, source, actor, job_id) values
        ('tn_x', 'sm_manager', 'vn_x', 'rl_manager', null, ${PROVENANCE}),
        ('tn_x', 'sm_manager', 'vn_y', 'rl_staff2', '2026-11-03T10:00:00Z', ${PROVENANCE}),
        ('tn_x', 'sm_admin', 'vn_x', 'rl_owner', null, ${PROVENANCE}),
        ('tn_x', 'sm_pin', 'vn_y', 'rl_manager2', null, ${PROVENANCE});
    `)
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`)
      await admin.end()
    }
    for (const folder of [before, through]) rmSync(folder, { recursive: true, force: true })
  }, 60_000)

  describe('stops before it writes anything', () => {
    let was: unknown
    beforeAll(async () => {
      was = await everything()
    })
    afterEach(async () => {
      await client.query('rollback').catch(() => undefined)
    })

    /** The answer to a migration run on top of one more fact, which is taken away again after. */
    async function stoppedBy(fact: string, undo: string): Promise<string> {
      await client.query(fact)
      const facts = await everything()
      const said = await migrateTo(through).then(() => 'it ran', messageOf)
      expect(await everything()).toEqual(facts)
      await client.query(undo)
      expect(await everything()).toEqual(was)
      return said
    }

    it('for an organisation without an owner', async () => {
      expect(
        await stoppedBy(
          `update restro.auth_member set role = 'admin' where id = 'am_8'`,
          `update restro.auth_member set role = 'owner' where id = 'am_8'`,
        ),
      ).toBe(
        'The roles were not moved and nothing was changed. tn_y (Club Z): the organisation has no owner',
      )
    })

    it('for one account on two people', async () => {
      expect(
        await stoppedBy(
          `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
            values ('sm_twice', 'tn_x', 'The same one', 'user_manager', ${PROVENANCE})`,
          `delete from restro.staff_members where id = 'sm_twice'`,
        ),
      ).toMatch(
        /^The roles were not moved.* tn_x \(Club X, Y+\): two people of the organisation have the same account$/,
      )
    })

    it("for an account of Restro's team that is a member, by its sign-in or as a person", async () => {
      const asMember = await stoppedBy(
        `insert into restro.operators (user_id, granted_by) values ('user_admin', 'test')`,
        `delete from restro.operators`,
      )
      expect(asMember).toMatch(
        /tn_x .*: an account of Restro's team is a member of the organisation$/,
      )
      const asPerson = await stoppedBy(
        `insert into restro.operators (user_id, granted_by) values ('user_team', 'test');
         insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
           values ('sm_team', 'tn_y', 'From the team', 'user_team', ${PROVENANCE})`,
        `delete from restro.staff_members where id = 'sm_team'; delete from restro.operators`,
      )
      expect(asPerson).toMatch(/tn_y \(Club Z\): an account of Restro's team is a member/)
    })

    it('for a role with "reservations.manage" without "reservations.tonight"', async () => {
      expect(
        await stoppedBy(
          `insert into restro.venue_roles (id, tenant_id, venue_id, name, permissions, source, actor, job_id)
            values ('rl_half', 'tn_x', 'vn_x', 'Half', '["reservations.manage"]', ${PROVENANCE})`,
          `delete from restro.venue_roles where id = 'rl_half'`,
        ),
      ).toMatch(/tn_x .*: a role has "reservations.manage" without "reservations.tonight"$/)
    })

    it('for a table that stays busy', async () => {
      const writer = new pg.Client({ connectionString: url.toString() })
      await writer.connect()
      try {
        await writer.query('begin')
        await writer.query('lock table restro.shared_devices in row exclusive mode')
        expect(await migrateTo(through).then(() => 'it ran', codeOf)).toBe('55P03')
      } finally {
        await writer.end()
      }
      expect(await everything()).toEqual(was)
    })
  })

  describe('and what it makes', () => {
    let was: unknown
    beforeAll(async () => {
      was = await everything()
      await migrateTo(through)
    }, 60_000)

    it('gives every role what follows from everything it held, and the old answers with it', async () => {
      const made = new Map(
        (await rows(`select id, permissions from restro.roles where venue_id is not null`)).map(
          (row) => [row['id'], row['permissions'] as string[]],
        ),
      )
      expect(made.size).toBe(ROLES.length)
      for (const role of ROLES) {
        const held = heldBefore(role.kind, role.permissions, role.known)
        expect(made.get(role.id), role.id).toEqual(newPermissionsOfRole([...held]))
        // Seeing everything of the night was never possible without seeing the night (§7).
        const back = held.includes('night.view_full') ? [...held, 'night.view'] : held
        expect(oldPermissionsOfRole(made.get(role.id) ?? []), role.id).toEqual(
          PERMISSIONS.filter((key) => back.includes(key) && key !== 'settings.codes'),
        )
      }
    })

    it("keeps each role's venue, name, kind and times, and says which was edited", async () => {
      expect(
        await rows(
          `select id, venue_id, name, kind, edited_at::text is not null as edited, archived_at,
                  catalogue_seen, source, actor, job_id, created_at = '2026-11-01T10:00:00Z' as created,
                  updated_at = '2026-11-02T10:00:00Z' as updated
             from restro.roles where id in ('rl_owner', 'rl_manager', 'rl_manager2', 'rl_set0') order by id`,
        ),
      ).toEqual(
        [
          {
            id: 'rl_manager',
            venue_id: 'vn_x',
            name: 'rl_manager',
            kind: 'manager',
            edited: false,
          },
          {
            id: 'rl_manager2',
            venue_id: 'vn_y',
            name: 'rl_manager2',
            kind: 'manager',
            edited: true,
          },
          {
            id: 'rl_owner',
            venue_id: 'vn_x',
            name: 'Owner (Club X)',
            kind: 'venue_owner',
            edited: false,
          },
          { id: 'rl_set0', venue_id: 'vn_x', name: 'rl_set0', kind: null, edited: false },
        ].map((row) => ({
          ...row,
          archived_at: null,
          catalogue_seen: 1,
          source: 'staff',
          actor: 'user:user_x',
          job_id: 'jb_x',
          created: true,
          updated: true,
        })),
      )
    })

    it('makes Owner, Admin and Shared tablet for every organisation', async () => {
      const made = await rows(
        `select tenant_id, kind, name, permissions, edited_at, source, actor, job_id
           from restro.roles where venue_id is null order by tenant_id, kind`,
      )
      expect(made).toEqual(
        ['tn_x', 'tn_y'].flatMap((tenant) =>
          (['admin', 'owner', 'shared_tablet'] as const).map((kind) => ({
            tenant_id: tenant,
            kind,
            name: shippedRole(kind).name,
            // The list as it was on the day: a permission added later comes with its own migration.
            permissions: shippedRole(kind).permissions.filter(
              (key) =>
                PERMISSION_LIST[key].since === 1 &&
                (kind !== 'shared_tablet' || !/^(payments|records)\./.test(key)),
            ),
            edited_at: null,
            source: 'restro',
            actor: 'system',
            job_id: 'permissions-conversion',
          })),
        ),
      )
    })

    it('and, with the migration of the money alerts, what an organisation made today gets', async () => {
      await client.query('begin')
      try {
        await client.query(readFileSync(join(MIGRATIONS, '0104_money_alerts.sql'), 'utf8'))
        const made = await rows(
          `select kind, permissions from restro.roles where kind in
             ('owner', 'admin', 'shared_tablet', 'venue_owner', 'manager', 'staff')
             and edited_at is null`,
        )
        expect(new Set(made.map((row) => row['kind'])).size).toBe(6)
        for (const row of made) {
          const kind = row['kind'] as ShippedRole
          // The list's second version has a migration of its own, with its own test.
          expect(row['permissions'], kind).toEqual(
            shippedRole(kind).permissions.filter((key) => PERMISSION_LIST[key].since !== 2),
          )
        }
      } finally {
        await client.query('rollback')
      }
    })

    it('makes a person of every owner and admin, and gives everybody what they had', async () => {
      const held = await rows(
        `select sm.tenant_id, sm.user_id, sm.display_name, coalesce(r.kind, r.name) as role, ra.venue_id,
                ra.ended_at is not null as ended
           from restro.role_assignments ra
           join restro.staff_members sm on sm.id = ra.staff_member_id
           join restro.roles r on r.id = ra.role_id
          order by sm.tenant_id, sm.user_id nulls last, ra.venue_id nulls first`,
      )
      const line = (
        tenant: string,
        user: string | null,
        name: string,
        role: string,
        venue: string | null,
        ended = false,
      ) => ({
        tenant_id: tenant,
        user_id: user === null ? null : `user_${user}`,
        display_name: name,
        role,
        venue_id: venue,
        ended,
      })
      expect(held).toEqual([
        line('tn_x', 'admin', 'The admin', 'admin', null),
        line('tn_x', 'admin', 'The admin', 'venue_owner', 'vn_x'),
        line('tn_x', 'both', 'both', 'owner', null),
        // Their archived row stays archived: a sign-in that is an owner's today keeps everything.
        line('tn_x', 'gone', 'gone', 'owner', null),
        line('tn_x', 'manager', 'The manager', 'manager', 'vn_x'),
        line('tn_x', 'manager', 'The manager', 'staff', 'vn_y', true),
        line('tn_x', 'owner', 'owner', 'owner', null),
        line('tn_x', null, 'Only a PIN', 'manager', 'vn_y'),
        line('tn_y', 'blank', 'Owner', 'admin', null),
        line('tn_y', 'other', 'other', 'owner', null),
      ])
      expect(
        await rows(`select id from restro.staff_members where user_id = 'user_tablet'`),
      ).toEqual([])
    })

    it('gives a live shared tablet its role, and none to one that was stopped', async () => {
      expect(
        await rows(
          `select d.id, r.kind, d.role_holder from restro.shared_devices d
             left join restro.roles r on r.id = d.role_id order by d.id`,
        ),
      ).toEqual([
        { id: 'dv_ended', kind: null, role_holder: null },
        { id: 'dv_live', kind: 'shared_tablet', role_holder: 'tablet' },
      ])
    })

    it('closes the old tables to the app', async () => {
      const app = new URL(appDatabaseUrl())
      app.pathname = `/${database}`
      const asApp = new pg.Client({ connectionString: app.toString() })
      await asApp.connect()
      try {
        for (const statement of [
          `update restro.venue_roles set name = 'x'`,
          `insert into restro.staff_assignments (tenant_id) values ('tn_x')`,
          `select 1 from restro.venue_roles`,
          `select 1 from restro.staff_assignments`,
        ]) {
          expect(await asApp.query(statement).then(() => 'it ran', codeOf), statement).toBe('42501')
        }
      } finally {
        await asApp.end()
      }
    })

    it('goes back to every row and right of the day, and can be run again', async () => {
      await goBack()
      expect(await everything()).toEqual(was)
      await migrateTo(through)
      expect(await rows(`select count(*)::int as n from restro.roles`)).toEqual([
        { n: ROLES.length + 6 },
      ])
    }, 60_000)

    it('gives nobody back what they lost in the meantime', async () => {
      await client.query(`
        update restro.role_assignments set ended_at = now()
          where staff_member_id = 'sm_manager' or role_id = 'rl_owner';
        update restro.role_assignments ra set ended_at = now() from restro.staff_members sm
          where sm.id = ra.staff_member_id and sm.user_id = 'user_both';
      `)
      await goBack()
      expect(
        await rows(
          `select staff_member_id from restro.staff_assignments where ended_at is null order by 1`,
        ),
      ).toEqual([{ staff_member_id: 'sm_pin' }])
      expect(
        await rows(
          `select id, role from restro.auth_member where organization_id = 'tn_x' order by id`,
        ),
      ).toEqual([
        { id: 'am_1', role: 'owner' },
        { id: 'am_2', role: 'member' },
        { id: 'am_3', role: 'admin' },
        { id: 'am_4', role: 'member' },
        { id: 'am_5', role: 'owner' },
        { id: 'am_6', role: 'left' },
        { id: 'am_7', role: 'member' },
      ])
    }, 60_000)
  })
})
