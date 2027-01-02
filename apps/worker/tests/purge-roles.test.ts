// Erasing a deleted venue (D83) whose tablets and people hold roles of its own (D212, #1528), on
// Postgres as the restro_purge role. Everything of the venue goes, whatever holds it, and every
// other row of the organisation stays exactly as it was; an interrupted run leaves everything and
// can be run again, and a run after the last one changes nothing. Then the order itself, watched
// while the purge runs and checked against every foreign key Postgres has: a table that names a
// row the purge erases is emptied before it. Skipped without a database or the purge role.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LocalPublishStore } from '@restro/assets'
import { newId } from '@restro/core'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { createPool, type DbPool } from '@restro/db'
import { getTableName } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { tillVenueLinks } from '../src/connectors'
import { purgeVenue } from '../src/jobs/purge'
import { ROUTINE_ERASED_TABLES } from '../src/jobs/purge-keys'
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

const SEED = { source: 'restro', actor: 'system', job_id: 'test-seed' }
const AGO = '2026-01-01T00:00:00Z'
const AHEAD = '2100-01-01T00:00:00Z'

/** Who works where, on which tablet, with which role, from which phone. */
const WATCHED = [
  'roles',
  'role_assignments',
  'shared_devices',
  'staff_members',
  'person_phones',
  'person_phone_codes',
  'push_subscriptions',
  'auth_user',
  'auth_member',
  'auth_session',
  'auth_passkey',
] as const

describe.skipIf(!hasPurge)(
  'erasing a venue whose roles are held (as the restro_purge role)',
  () => {
    let db: TestDatabase
    let pool: DbPool
    let purgePool: DbPool
    let root: string
    const tenantId = newId('tn')

    const query = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
      withOwnerClient(db.ownerUrl, async (client) => (await client.query(text, values)).rows as T[])
    async function insert(table: string, row: Record<string, unknown>) {
      const columns = Object.keys(row)
      await query(
        `insert into restro.${table} (${columns.join(', ')})
       values (${columns.map((_, at) => `$${at + 1}`).join(', ')})`,
        Object.values(row),
      )
    }
    const purge = (venueId: string) =>
      purgeVenue(
        { purgePool, pool, store: new LocalPublishStore({ rootDir: root }) },
        { tenantId, venueId },
      )
    const venue = async (name: string) =>
      (await prepareVenue(pool, tenantId, { name, slug: testSlug('purge-roles') })).id
    const bin = (venueId: string) =>
      query('update restro.venues set archived_at = $2 where id = $1', [venueId, AGO])

    async function role(venueId: string | null, name: string, archived = false) {
      const id = newId('rl')
      await insert('roles', {
        id,
        tenant_id: tenantId,
        venue_id: venueId,
        name,
        permissions: [],
        catalogue_seen: 1,
        archived_at: archived ? AGO : null,
        ...SEED,
      })
      return id
    }
    async function person(name: string) {
      const id = newId('sm')
      await insert('staff_members', { id, tenant_id: tenantId, display_name: name, ...SEED })
      return id
    }
    const give = (who: string, roleId: string, venueId: string | null, ended = false) =>
      insert('role_assignments', {
        id: newId('ra'),
        tenant_id: tenantId,
        staff_member_id: who,
        role_id: roleId,
        role_holder: 'any',
        venue_id: venueId,
        ended_at: ended ? AGO : null,
        ...SEED,
      })
    /** An account of this organisation with one session. */
    async function account(email: string) {
      const id = newId('us')
      await insert('auth_user', { id, name: 'Somebody', email: `${id.toLowerCase()}@${email}` })
      await insert('auth_member', {
        id: `mb-${id}`,
        organization_id: tenantId,
        user_id: id,
        role: 'member',
      })
      await insert('auth_session', { id: `se-${id}`, expires_at: AHEAD, token: id, user_id: id })
      return id
    }
    /** A tablet paired with a code, on `roleId`; a stopped one keeps the role it had. */
    async function tablet(venueId: string, roleId: string, who: string, stopped = false) {
      const userId = await account('devices.restro.invalid')
      await insert('shared_devices', {
        id: newId('dv'),
        tenant_id: tenantId,
        venue_id: venueId,
        name: 'Bar tablet',
        session_id: `se-${userId}`,
        account_user_id: userId,
        credential_hash: 'd'.repeat(64),
        role_id: roleId,
        role_holder: 'any',
        person_staff_member_id: who,
        person_at: AGO,
        revoked_at: stopped ? AGO : null,
        ...SEED,
      })
      return userId
    }
    /** Their own phone, signed in, and a code that waits at `venueId` for another. */
    async function phone(who: string, venueId: string, selector: string) {
      const userId = await account('people.restro.invalid')
      await query('update restro.staff_members set user_id = $2 where id = $1', [who, userId])
      await insert('auth_passkey', {
        id: `pk-${userId}`,
        user_id: userId,
        credential_id: `pk-${userId}`,
        public_key: 'a-key',
        rp_id: 'localhost',
        copyable: true,
        copied: true,
      })
      await insert('person_phones', {
        id: newId('pn'),
        tenant_id: tenantId,
        staff_member_id: who,
        passkey_id: `pk-${userId}`,
        given_by: 'operator:us_team',
        ...SEED,
      })
      await insert('person_phone_codes', {
        id: newId('pc'),
        tenant_id: tenantId,
        staff_member_id: who,
        venue_id: venueId,
        given_by: 'operator:us_team',
        selector,
        code_hash: 'c'.repeat(64),
        expires_at: AHEAD,
        ...SEED,
      })
    }
    /** Every row of the watched tables, whole. */
    async function everyRow() {
      const rows: Record<string, Record<string, unknown>[]> = {}
      for (const table of WATCHED) {
        rows[table] = (
          await query<{ row: Record<string, unknown> }>(
            `select to_jsonb(t) as row from restro.${table} t order by to_jsonb(t)::text`,
          )
        ).map(({ row }) => row)
      }
      return rows
    }

    beforeAll(async () => {
      db = await createTestDatabase()
      root = await mkdtemp(path.join(tmpdir(), 'restro-purge-roles-'))
      pool = createPool(db.appUrl, { applicationName: 'restro-worker-purge-roles', max: 4 })
      purgePool = createPool(db.purgeUrl ?? '', { applicationName: 'restro-worker-purge-rl' })
      await prepareTenant(pool, { tenantId, name: 'Roles club' })
      await insert('auth_organization', {
        id: tenantId,
        name: 'Roles club',
        slug: testSlug('roles-club'),
      })
    })

    afterAll(async () => {
      await purgePool?.end()
      await pool?.end()
      await db?.drop()
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    })

    it('erases the venue with its tablets, people’s roles and codes, and touches nothing else', async () => {
      const gone = await venue('Gone Bar')
      const stays = await venue('Other Bar')
      const ofTheClub = await role(null, 'Club staff')
      const itsOwn = await role(gone, 'Gone staff')
      // Put away when the roles were joined (migration 0105): what had ended then still names it.
      const putAway = await role(gone, 'Gone staff before', true)
      const ofTheOther = await role(stays, 'Other staff')

      const here = await person('Works here')
      await give(here, itsOwn, gone)
      await give(here, putAway, gone, true)
      const both = await person('Works here and there')
      await give(both, itsOwn, gone)
      await give(both, ofTheClub, gone)
      await give(both, ofTheOther, stays)
      const everywhere = await person('Works everywhere')
      await give(everywhere, ofTheClub, null)
      await phone(here, gone, 'AAA')
      await phone(both, gone, 'BBB')
      await phone(everywhere, stays, 'CCC')

      const itsTablets = [
        await tablet(gone, itsOwn, both),
        await tablet(gone, ofTheClub, here),
        await tablet(gone, itsOwn, here, true),
        await tablet(gone, putAway, everywhere, true),
      ]
      await tablet(stays, ofTheOther, both)
      await tablet(stays, ofTheClub, everywhere)
      await tablet(stays, ofTheOther, here, true)
      await bin(gone)
      const before = await everyRow()

      // Interrupted at its last row: nothing of it is erased.
      await query(`create function public.stop_here() returns trigger language plpgsql
                 as $$ begin raise exception 'interrupted'; end $$`)
      await query(`create trigger stop_here before delete on restro.venues
                 for each row execute function public.stop_here()`)
      try {
        await expect(purge(gone)).rejects.toMatchObject({
          cause: expect.objectContaining({ message: 'interrupted' }),
        })
      } finally {
        await query('drop trigger stop_here on restro.venues')
      }
      expect(await everyRow()).toEqual(before)

      expect(await purge(gone)).toMatchObject({
        status: 'purged',
        counts: {
          roles: 2,
          role_assignments: 4,
          shared_devices: 4,
          device_accounts: 4,
          person_phone_codes: 2,
          venues: 1,
        },
      })
      const ofTheVenue = (row: Record<string, unknown>) =>
        row.venue_id === gone ||
        itsTablets.some((account) => account === row.user_id || account === row.id)
      const left = Object.fromEntries(
        Object.entries(before).map(([table, rows]) => [table, rows.filter((r) => !ofTheVenue(r))]),
      )
      expect(await everyRow()).toEqual(left)

      expect(await purge(gone)).toEqual({ status: 'missing' })
      expect(await everyRow()).toEqual(left)
    })

    it('empties every table that names an erased row before that row’s own (D67)', async () => {
      const watched = await venue('Watched Bar')
      // A statement trigger fires for a delete that finds no row too, so the venue needs a row only
      // where the job asks first: a menu and a published version. What is watched is the order of
      // the job and of the routines it calls.
      const { id: menuId } = await prepareMenu(pool, tenantId, watched)
      await insert('snapshots', {
        id: newId('sn'),
        tenant_id: tenantId,
        menu_id: menuId,
        venue_id: watched,
        version: 1,
        hash: 'e'.repeat(64),
        body: {},
        status: 'published',
        reason: 'manual',
        actor: 'system',
        published_at: AGO,
      })
      await bin(watched)
      await query('create schema watch')
      await query('create table watch.deletes (at bigserial primary key, name text not null)')
      await query(`create function watch.note() returns trigger language plpgsql security definer
                 as $$ begin
                   insert into watch.deletes (name) values (tg_table_name); return null;
                 end $$`)
      await query(`do $$ declare t regclass; begin
                   for t in select oid from pg_class
                             where relnamespace = 'restro'::regnamespace and relkind = 'r' loop
                     execute format('create trigger watch_deletes before delete on %s
                                     for each statement execute function watch.note()', t);
                   end loop;
                 end $$`)
      expect(await purge(watched)).toMatchObject({ status: 'purged' })

      // Keys that set null or cascade answer for themselves, as one inside a table does within a
      // statement. Into the accounts a routine erases, its own checks answer (`purge-keys.ts`).
      const keys = await query<{ child: string; key: string; parent: string; first: boolean }>(
        `with step as (select name, min(at) as at from watch.deletes group by name)
       select child.relname as child, c.conname as key, parent.relname as parent,
              coalesce(emptied.at < erased.at, false) as first
         from pg_constraint c
         join pg_class child on child.oid = c.conrelid
         join pg_class parent on parent.oid = c.confrelid
         join step erased on erased.name = parent.relname
         left join step emptied on emptied.name = child.relname
        where c.contype = 'f' and c.connamespace = 'restro'::regnamespace
          and c.conrelid <> c.confrelid and c.confdeltype in ('a', 'r')
          and not parent.relname = any($1)
        order by child.relname, c.conname`,
        [ROUTINE_ERASED_TABLES],
      )
      expect(keys.map(({ parent }) => parent)).toEqual(
        expect.arrayContaining(['venues', 'roles', 'tables', 'menus', 'nodes', 'payments']),
      )
      const late = keys.filter(({ child, first }) => {
        // Its link is released when the venue is deleted, and a purge refuses while one is left.
        return !first && child !== getTableName(tillVenueLinks)
      })
      expect(late.map(({ child, key, parent }) => `${child}.${key} into ${parent}`)).toEqual([])
    })
  },
)
