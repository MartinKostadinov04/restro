// The migration that gives every backing of a song request an id of its own (#1028, D200), on a
// scratch database of its own: migrated to the one before, seeded with `song_supports` rows as they
// stood then — with no id column at all — then migrated through it. The table has live rows, so the
// column cannot simply be added NOT NULL: every row that was there must come out with a fresh `sb_`
// id, all of them different, with every other column untouched, the table back to forcing row-level
// security, and its primary key where it was. Skipped without a database.
//
// Rows are sorted in JavaScript on both sides, never by SQL `order by` (CLAUDE.md).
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
const TAG = '0083_song_support_id'

/** How many backings the seed writes: enough that every character of the alphabet turns up. */
const MANY = 300

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-sbid-'))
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

/** A session hash the table's own check accepts: 64 hex characters, one per guest of the seed. */
const hashOf = (n: number) => String(n).padStart(4, '0').repeat(16)

describe.skipIf(!hasDatabase)('the migration that gives a backing its own id (#1028)', () => {
  const database = `restro_sbid_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const before = migrationsFolder(false)
  const through = migrationsFolder(true)
  const requestOne = 'sq_One'
  const requestTwo = 'sq_Two'
  let admin: pg.Client
  let client: pg.Client

  const migrateTo = (folder: string) =>
    migrate(drizzle({ client }), {
      migrationsFolder: folder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })

  /** A backing as the service path wrote one before the id (the foreign keys are off: the data alone is under test). */
  const insertOldBacking = (requestId: string, n: number, name: string | null) =>
    client.query(
      `insert into restro.song_supports
         (tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
          amount_minor, greeting_minor, source, actor, job_id)
       values ('org_x', 'vn_x', $1, $2, $3, true, 0, 0, 'restro', 'system', 'test-seed')`,
      [requestId, hashOf(n), name],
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
    // Two guests of one request and one of another: the key the table had, and the pair the id must
    // not disturb.
    await insertOldBacking(requestOne, 1, 'Ana')
    await insertOldBacking(requestOne, 2, null)
    await insertOldBacking(requestTwo, 3, 'Boyan')
    for (let n = 0; n < MANY; n += 1) await insertOldBacking(requestTwo, n + 10, null)
    await migrateTo(through)
  }, 180_000)

  afterAll(async () => {
    await client?.end()
    if (admin !== undefined) {
      await admin.query(`drop database if exists ${database} with (force)`)
      await admin.end()
    }
    rmSync(before, { recursive: true, force: true })
    rmSync(through, { recursive: true, force: true })
  }, 60_000)

  it('gives every backing that was there its own `sb_` id, and no two of them the same', async () => {
    const { rows } = await client.query<{ id: string; guest_session_hash: string }>(
      'select id, guest_session_hash from restro.song_supports',
    )
    expect(rows).toHaveLength(MANY + 3)
    for (const row of rows) expect(row.id).toMatch(/^sb_[0-9A-Za-z]{22}$/)
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length)
    // Every character of the base62 alphabet is reachable: the rejection sampling of 0020 and
    // core's `newId`, not a hex or a lower-case slice of one.
    const body = rows.map((row) => row.id.slice(3)).join('')
    expect(/[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body)).toBe(true)
  })

  it('leaves every other column of a backing as it was', async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      `select song_request_id, guest_session_hash, guest_name, is_free, amount_minor::int as amount_minor,
              greeting_minor::int as greeting_minor, greeting_text, greeting_state, actor
         from restro.song_supports where guest_session_hash in ($1, $2, $3)`,
      [hashOf(1), hashOf(2), hashOf(3)],
    )
    expect(
      [...rows].sort((a, b) =>
        String(a.guest_session_hash) < String(b.guest_session_hash) ? -1 : 1,
      ),
    ).toEqual([
      {
        song_request_id: requestOne,
        guest_session_hash: hashOf(1),
        guest_name: 'Ana',
        is_free: true,
        amount_minor: 0,
        greeting_minor: 0,
        greeting_text: null,
        greeting_state: null,
        actor: 'system',
      },
      {
        song_request_id: requestOne,
        guest_session_hash: hashOf(2),
        guest_name: null,
        is_free: true,
        amount_minor: 0,
        greeting_minor: 0,
        greeting_text: null,
        greeting_state: null,
        actor: 'system',
      },
      {
        song_request_id: requestTwo,
        guest_session_hash: hashOf(3),
        guest_name: 'Boyan',
        is_free: true,
        amount_minor: 0,
        greeting_minor: 0,
        greeting_text: null,
        greeting_state: null,
        actor: 'system',
      },
    ])
  })

  it('requires the id from now on, in our own format, and once per tenant', async () => {
    await expect(
      client.query(
        `insert into restro.song_supports
           (tenant_id, venue_id, song_request_id, guest_session_hash, is_free, amount_minor,
            greeting_minor, source, actor, job_id)
         values ('org_x', 'vn_x', $1, $2, true, 0, 0, 'restro', 'system', 'test-seed')`,
        [requestTwo, hashOf(9991)],
      ),
    ).rejects.toThrow(/id/)
    await expect(
      client.query(
        `insert into restro.song_supports
           (id, tenant_id, venue_id, song_request_id, guest_session_hash, is_free, amount_minor,
            greeting_minor, source, actor, job_id)
         values ('sq_aaaaaaaaaaaaaaaaaaaaaa', 'org_x', 'vn_x', $1, $2, true, 0, 0, 'restro',
                 'system', 'test-seed')`,
        [requestTwo, hashOf(9992)],
      ),
    ).rejects.toThrow(/song_supports_id_format/)
    const taken = (
      await client.query<{ id: string }>(
        'select id from restro.song_supports where guest_session_hash = $1',
        [hashOf(1)],
      )
    ).rows[0]?.id
    await expect(
      client.query(
        `insert into restro.song_supports
           (id, tenant_id, venue_id, song_request_id, guest_session_hash, is_free, amount_minor,
            greeting_minor, source, actor, job_id)
         values ($3, 'org_x', 'vn_x', $1, $2, true, 0, 0, 'restro', 'system', 'test-seed')`,
        [requestTwo, hashOf(9993), taken],
      ),
    ).rejects.toThrow(/song_supports_tenant_id_id_unique/)
  })

  it('leaves the primary key where it was, and the table forcing row-level security again', async () => {
    const { rows: key } = await client.query<{ column_name: string }>(
      `select a.attname as column_name
         from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.conname = 'song_supports_pkey'`,
    )
    expect([...key.map((row) => row.column_name)].sort()).toEqual([
      'guest_session_hash',
      'song_request_id',
      'tenant_id',
    ])
    const { rows: forced } = await client.query<{ relforcerowsecurity: boolean }>(
      `select relforcerowsecurity from pg_class
        where oid = 'restro.song_supports'::regclass`,
    )
    expect(forced).toEqual([{ relforcerowsecurity: true }])
  })
})
