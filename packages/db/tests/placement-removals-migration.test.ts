// The migration that keeps what a person took out of a menu for good (0102; #824), on a scratch
// database of its own: migrated to the one before, seeded with a change log as `apply()` writes it,
// then migrated through it. Each case is one item. Skipped without a database.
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
const TAG = '0102_placement_removals'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-plr-'))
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

const PERSON = { source: 'manual', actor: 'user:us_x' }
const TILL = { source: 'till:in_x', actor: 'integration:in_x' }
type Author = typeof PERSON

describe.skipIf(!hasDatabase)(
  'the lasting record of what a person took out of a menu (0102)',
  () => {
    const database = `restro_plr_${randomUUID().replaceAll('-', '').slice(0, 12)}`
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
    const node = (id: string, type: string, parent: string | null, status = 'active') =>
      client.query(
        `insert into restro.nodes (id, tenant_id, node_type, parent_id, sort_key, status)
       values ($1, 'tn_x', $2, $3, $4, $5)`,
        [id, type, parent, parent === null ? null : 'a0', status],
      )
    const put = (item: string, section: string) =>
      client.query(
        `insert into restro.placements (tenant_id, item_id, section_id, sort_key)
       values ('tn_x', $1, $2, 'a0')`,
        [item, section],
      )
    let change = 0
    /** One line of the log; lines of one change set share `set`. */
    const log = (nodeId: string, op: string, by: Author, value: object, set = `cs_${++change}`) =>
      client.query(
        `insert into restro.events
         (tenant_id, node_id, op, field_key, layer, scope, old_value, new_value, source, actor,
          job_id, change_set_id, at)
       values ('tn_x', $1, $2, 'placement', 'manual', 'master', $3, $4, $5, $6, 'jb_x', $7,
          '2026-12-01T20:00:00Z')`,
        [
          nodeId,
          op,
          op === 'removePlacement' ? JSON.stringify(value) : null,
          op === 'removePlacement' ? null : JSON.stringify(value),
          by.source,
          by.actor,
          set,
        ],
      )
    const placed = (item: string, section: string, by = TILL) =>
      log(item, 'setPlacement', by, { section, sort_key: 'a0' })
    const taken = (item: string, section: string, by = PERSON, set?: string) =>
      log(item, 'removePlacement', by, { section, sort_key: 'a0' }, set)

    beforeAll(async () => {
      admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
      await admin.connect()
      await admin.query(`create database ${database}`)
      const url = new URL(ownerDatabaseUrl())
      url.pathname = `/${database}`
      client = new pg.Client({ connectionString: url.toString() })
      await client.connect()
      await migrateTo(before)
      await client.query("insert into restro.tenants (id, name) values ('tn_x', 'X')")
      // Row-level security is forced on the owner too, so the seed names its organisation.
      await client.query("select set_config('app.tenant_id', 'tn_x', false)")

      for (const menu of ['nd_menu1', 'nd_menu2']) await node(menu, 'menu', null)
      await node('nd_s1', 'section', 'nd_menu1')
      await node('nd_s1b', 'section', 'nd_menu1')
      await node('nd_deep', 'section', 'nd_s1')
      await node('nd_binned', 'section', 'nd_menu1', 'archived')
      await node('nd_s2', 'section', 'nd_menu2')
      for (const item of [
        'nd_out',
        'nd_deepout',
        'nd_back',
        'nd_again',
        'nd_till',
        'nd_deleted',
        'nd_moved',
        'nd_two',
      ]) {
        await node(item, 'item', null)
      }

      await placed('nd_out', 'nd_s1')
      await taken('nd_out', 'nd_s1')
      // From a section inside a section: the record names the menu, not the section above.
      await placed('nd_deepout', 'nd_deep')
      await taken('nd_deepout', 'nd_deep')
      await taken('nd_back', 'nd_s1')
      await placed('nd_back', 'nd_s1b', PERSON)
      await put('nd_back', 'nd_s1b')
      await taken('nd_again', 'nd_s1')
      await placed('nd_again', 'nd_s1', PERSON)
      await taken('nd_again', 'nd_s1', PERSON, 'cs_last')
      await taken('nd_till', 'nd_s1', TILL)
      await taken('nd_deleted', 'nd_binned', PERSON, 'cs_deletion')
      await client.query(
        `insert into restro.events
         (tenant_id, node_id, op, field_key, layer, scope, old_value, new_value, source, actor,
          job_id, change_set_id)
       values ('tn_x', 'nd_binned', 'setNodeStatus', 'status', 'manual', 'master', '"active"',
          '"archived"', 'manual', 'user:us_x', 'jb_x', 'cs_deletion')`,
      )
      // A move: placed first, then taken out of the old section, in one change set.
      await log(
        'nd_moved',
        'setPlacement',
        PERSON,
        { section: 'nd_s1b', sort_key: 'a0' },
        'cs_move',
      )
      await taken('nd_moved', 'nd_s1', PERSON, 'cs_move')
      await put('nd_moved', 'nd_s1b')
      // Out of one menu, still in the other.
      await taken('nd_two', 'nd_s1')
      await placed('nd_two', 'nd_s2')
      await put('nd_two', 'nd_s2')

      await client.query("select set_config('app.tenant_id', '', false)")
      await migrateTo(through)
    }, 120_000)

    afterAll(async () => {
      await client?.end()
      await admin?.query(`drop database if exists ${database}`)
      await admin?.end()
      rmSync(before, { recursive: true, force: true })
      rmSync(through, { recursive: true, force: true })
    })

    const records = async () => {
      await client.query("select set_config('app.tenant_id', 'tn_x', false)")
      const { rows } = await client.query<Record<string, unknown> & { item_id: string }>(
        'select * from restro.placement_removals',
      )
      return new Map(rows.map((row) => [row.item_id, row]))
    }

    it('gives an open record to what a person took out and nobody put back, and to nothing else', async () => {
      const found = [...(await records()).values()].map((row) => [
        row.item_id,
        row.menu_id,
        row.cleared_at,
      ])
      expect(found.map((row) => row.join(' ')).sort()).toEqual([
        'nd_again nd_menu1 ',
        'nd_deepout nd_menu1 ',
        'nd_out nd_menu1 ',
        'nd_two nd_menu1 ',
      ])
    })

    it('carries the provenance and the time of the newest removal (rule 2)', async () => {
      expect((await records()).get('nd_again')).toMatchObject({
        tenant_id: 'tn_x',
        layer: 'manual',
        source: 'manual',
        actor: 'user:us_x',
        job_id: 'jb_x',
        change_set_id: 'cs_last',
        removed_at: new Date('2026-12-01T20:00:00Z'),
      })
    })

    it('leaves row-level security forced on every table it touched', async () => {
      const { rows } = await client.query<{ relname: string }>(
        `select relname from pg_class
       where relnamespace = 'restro'::regnamespace and relrowsecurity and relforcerowsecurity
         and relname in ('nodes', 'placements', 'events', 'placement_removals')`,
      )
      expect(rows.map((row) => row.relname).sort()).toEqual([
        'events',
        'nodes',
        'placement_removals',
        'placements',
      ])
    })
  },
)
