// The migration that leaves a venue one greeting price and one give-away switch (#1089, D204), on
// a scratch database of its own: migrated to the one before, seeded with the price and settings
// rows as they stood then — a pair of price columns and two pairs of switches — then migrated
// through it.
//
// **What a plain rename would lose, and what this file is for.** Each pair had one column per kind
// of greeting D169 priced, and a venue could have set either one alone. Renaming the tied column
// and dropping the other would reset to null the price of every venue that had priced only the
// stand-alone kind, and turn off every venue that had turned on only the other half of a switch
// pair. So the migration renames the survivor and merges the other one's value into it, and the
// cases below are the shapes that tell a merge from a rename:
//
//   - the price, in four shapes: tied only, stand-alone only, both (the tied one stands, D204),
//     neither. Shape 2 is the one a rename loses; shape 3 fails if the coalesce is flipped.
//   - each switch pair, in four shapes: neither on, either one on, both on. The asymmetric venues
//     are also what catches a merge that crosses the two pairs — one venue takes greetings and
//     gives none away, another the other way round, so a column merged from the wrong pair shows.
//
// It is replayed twice: by a superuser, as a developer's machine and CI have, and by an owner that
// cannot bypass row-level security, as a hosted database has (`packages/db/CLAUDE.md`, Backfills;
// `greeting-order-migration.test.ts` holds the same pair for 0086). That second replay is what the
// `NO FORCE` wrap around each merge is for: under forced row-level security that owner matches no
// row, so an unwrapped update would carry nothing over and say nothing about it. The seed and
// every reading of the result run as the superuser either way.
//
// Foreign keys are off for the seed (`session_replication_role`): the venues and the tenant these
// rows name do not exist, and what is under test is the columns, not the references.
//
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

import { hasDatabase, ownerDatabaseUrl } from './database'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
const TAG = '0087_one_greeting_price'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-price-'))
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

/** The four price shapes, by the venue each was seeded on: tied, stand-alone, and what must stand. */
const PRICES = [
  { venue: 'vn_price_tied', tied: 500, alone: null, expected: 500 },
  { venue: 'vn_price_alone', tied: null, alone: 300, expected: 300 },
  { venue: 'vn_price_both', tied: 700, alone: 300, expected: 700 },
  { venue: 'vn_price_none', tied: null, alone: null, expected: null },
] as const

/**
 * The switch shapes, by venue. Each row is one venue's four old switches and the two the migration
 * must leave: `greetings_on` is on where the venue had either kind of greeting on, and
 * `free_greetings_on` where it gave either kind away.
 */
const SWITCHES = [
  { venue: 'vn_sw_off', tied: false, standing: false, freeTied: false, freeAlone: false },
  { venue: 'vn_sw_tied', tied: true, standing: false, freeTied: true, freeAlone: false },
  { venue: 'vn_sw_alone', tied: false, standing: true, freeTied: false, freeAlone: true },
  { venue: 'vn_sw_both', tied: true, standing: true, freeTied: true, freeAlone: true },
  // The two asymmetric venues: a column merged from the wrong pair crosses here and nowhere else.
  { venue: 'vn_sw_takes', tied: true, standing: false, freeTied: false, freeAlone: false },
  { venue: 'vn_sw_gives', tied: false, standing: false, freeTied: true, freeAlone: false },
] as const

describe.skipIf(!hasDatabase).each([
  { owner: 'a superuser', bypasses: true },
  { owner: 'an owner that cannot bypass row-level security', bypasses: false },
])('the migration that leaves one greeting price, replayed by $owner', ({ bypasses }) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `restro_price_${suffix}`
  const role = `restro_price_${suffix}`
  const password = randomUUID()
  const before = migrationsFolder(false)
  const through = migrationsFolder(true)
  let admin: pg.Client
  let client: pg.Client
  let owner: pg.Client

  /** The migrations run as the owner under test; the seed and the readings as the superuser. */
  const migrateTo = (folder: string) =>
    migrate(drizzle({ client: owner }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
    await admin.connect()
    if (bypasses) {
      await admin.query(`create database ${database}`)
    } else {
      // A scratch role for this test only: nothing in the app uses an owner like it. It may set
      // `session_replication_role`, which the seed of the replay needs. It still cannot bypass
      // row-level security -- the whole point of the replay -- and the first test proves it.
      await admin.query(
        `create role ${role} login nosuperuser nobypassrls nocreaterole nocreatedb password '${password}'`,
      )
      await admin.query(`grant set on parameter session_replication_role to ${role}`)
      await admin.query(`create database ${database} owner ${role}`)
    }
    const url = new URL(ownerDatabaseUrl())
    url.pathname = `/${database}`
    client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    if (bypasses) {
      owner = client
    } else {
      const ownerUrl = new URL(url.toString())
      ownerUrl.username = role
      ownerUrl.password = encodeURIComponent(password)
      owner = new pg.Client({ connectionString: ownerUrl.toString() })
      await owner.connect()
    }
    await migrateTo(before)
    await client.query('set session_replication_role = replica')
    for (const [n, shape] of PRICES.entries()) {
      await client.query(
        `insert into restro.song_prices
           (id, tenant_id, venue_id, request_minor, tied_greeting_minor, free_greeting_minor,
            currency, source, actor, job_id)
         values ($1, 'org_x', $2, 500, $3::bigint, $4::bigint, 'EUR', 'restro', 'system',
                 'test-seed')`,
        [`pl_seed${n}`, shape.venue, shape.tied, shape.alone],
      )
    }
    for (const shape of SWITCHES) {
      await client.query(
        `insert into restro.song_settings
           (tenant_id, venue_id, requests_on, tied_greetings_on, free_standing_greetings_on,
            free_tied_greetings_on, free_standalone_greetings_on, source, actor, job_id)
         values ('org_x', $1, true, $2, $3, $4, $5, 'restro', 'system', 'test-seed')`,
        [shape.venue, shape.tied, shape.standing, shape.freeTied, shape.freeAlone],
      )
    }
    // The rows above name a venue and a tenant that do not exist, which the seed could write only
    // because foreign keys are off on its own session; the merges then update those same rows, so
    // the replay gives the owner's session the setting too. Triggers are not row-level security --
    // the owner stays subject to every policy, which is what this replay is for. Where `owner` is
    // `client`, the line before the seed set it for both.
    if (!bypasses) await owner.query('set session_replication_role = replica')
    await migrateTo(through)
  }, 180_000)

  afterAll(async () => {
    if (!bypasses) await owner?.end()
    await client?.end()
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`)
      if (!bypasses) {
        await admin.query(`revoke set on parameter session_replication_role from ${role}`)
        await admin.query(`drop role if exists ${role}`)
      }
      await admin.end()
    }
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  }, 60_000)

  it('is the owner it says it is (the run would prove nothing otherwise)', async () => {
    const { rows } = await owner.query<{ bypass: boolean }>(
      'select rolsuper or rolbypassrls as bypass from pg_roles where rolname = current_user',
    )
    expect(rows[0]?.bypass).toBe(bypasses)
  })

  it('carries over the greeting price of every venue that had set one', async () => {
    const { rows } = await client.query<{ venue_id: string; greeting_minor: number | null }>(
      `select venue_id, greeting_minor::int as greeting_minor from restro.song_prices
        where venue_id = any($1) order by venue_id`,
      [[...PRICES.map((shape) => shape.venue)]],
    )
    expect(rows).toEqual(
      [...PRICES]
        .map((shape) => ({ venue_id: shape.venue, greeting_minor: shape.expected }))
        .sort((a, b) => (a.venue_id < b.venue_id ? -1 : 1)),
    )
  })

  it('leaves the venue its two switches, on where either of a pair was on', async () => {
    const { rows } = await client.query<{
      venue_id: string
      greetings_on: boolean
      free_greetings_on: boolean
    }>(
      `select venue_id, greetings_on, free_greetings_on from restro.song_settings
        where venue_id = any($1) order by venue_id`,
      [[...SWITCHES.map((shape) => shape.venue)]],
    )
    expect(rows).toEqual(
      [...SWITCHES]
        .map((shape) => ({
          venue_id: shape.venue,
          greetings_on: shape.tied || shape.standing,
          free_greetings_on: shape.freeTied || shape.freeAlone,
        }))
        .sort((a, b) => (a.venue_id < b.venue_id ? -1 : 1)),
    )
  })

  it('takes the second price and the two spent switches off the tables', async () => {
    const columnsOf = async (table: string) =>
      (
        await client.query<{ column_name: string }>(
          `select column_name from information_schema.columns
             where table_schema = 'restro' and table_name = $1`,
          [table],
        )
      ).rows.map((row) => row.column_name)
    const prices = await columnsOf('song_prices')
    expect(prices).toContain('greeting_minor')
    for (const gone of ['tied_greeting_minor', 'free_greeting_minor']) {
      expect(prices).not.toContain(gone)
    }
    const settings = await columnsOf('song_settings')
    expect(settings).toContain('greetings_on')
    expect(settings).toContain('free_greetings_on')
    for (const gone of [
      'tied_greetings_on',
      'free_standing_greetings_on',
      'free_tied_greetings_on',
      'free_standalone_greetings_on',
    ]) {
      expect(settings).not.toContain(gone)
    }
  })

  // Dropping a column takes a check that names it with it, silently, so the migration drops this
  // one by name and writes it again for the column that stands. Without that it would be gone, and
  // a price of nothing -- which rule 8 and D196 forbid, a free greeting being the absence of a
  // price and not a price of zero -- would be storable again.
  it('still refuses a greeting price of nothing, under the name the check had', async () => {
    await expect(
      client.query(
        `insert into restro.song_prices
           (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
         values ('pl_zero', 'org_x', 'vn_price_zero', 500, 0, 'EUR', 'restro', 'system', 'test')`,
      ),
    ).rejects.toThrow(/song_prices_greeting_minor/)
    await expect(
      client.query(
        `insert into restro.song_prices
           (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
         values ('pl_neg', 'org_x', 'vn_price_neg', 500, -100, 'EUR', 'restro', 'system', 'test')`,
      ),
    ).rejects.toThrow(/song_prices_greeting_minor/)
    // And it still takes a price, and no price at all.
    await client.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ('pl_ok', 'org_x', 'vn_price_ok', 500, 300, 'EUR', 'restro', 'system', 'test'),
              ('pl_free', 'org_x', 'vn_price_free', 500, null, 'EUR', 'restro', 'system', 'test')`,
    )
  })

  it('leaves both tables forcing row-level security after the merges', async () => {
    const { rows } = await client.query<{
      table: string
      relrowsecurity: boolean
      relforcerowsecurity: boolean
    }>(
      `select relname as table, relrowsecurity, relforcerowsecurity from pg_class
         where oid in ('restro.song_prices'::regclass, 'restro.song_settings'::regclass)
         order by relname`,
    )
    expect(rows).toEqual([
      { table: 'song_prices', relrowsecurity: true, relforcerowsecurity: true },
      { table: 'song_settings', relrowsecurity: true, relforcerowsecurity: true },
    ])
  })
})
