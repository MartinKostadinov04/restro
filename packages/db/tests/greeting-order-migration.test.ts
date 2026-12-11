// The migration that makes a greeting an order of its own (#1086, D203), on a scratch database of
// its own: migrated to the one before, seeded with rows as they stood then — a song carrying a
// tied greeting, a greeting of the old shape, a plain song, and a backing with a greeting of its
// own — then migrated through it.
//
// What it holds:
//   - the clean-up clears the words a song row may no longer carry, and nothing else of that row;
//   - a greeting of the old shape keeps its words: there is no backfill, and none is wanted;
//   - the state columns of both tables go, `song_requests.greeting_text` and
//     `song_supports.greeting_minor` stay, and the table forces row-level security again;
//   - every check the migration adds or replaces refuses what it is there to refuse, by name.
//
// Foreign keys are off for the seed and the inserts (`session_replication_role`): the row shapes
// and the checks are what is under test, and the attachment's own foreign key is the tenant pair
// every reference of this table uses. Whose song a greeting may name is the command's to refuse
// (`packages/core/src/service/songs/greetings.test.ts`), not the database's.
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
const TAG = '0086_greeting_order_attachment'

interface Journal {
  entries: { idx: number; tag: string; when: number }[]
}

/** A migrations folder holding the migrations before this one, or, with `through`, this one too. */
function migrationsFolder(through: boolean): string {
  const folder = mkdtempSync(join(tmpdir(), 'restro-greet-'))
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

const DAY = '2026-12-11'
const TIED = 'sq_Tied'
const GREETING = 'sq_Greet'
const PLAIN = 'sq_Plain'

describe.skipIf(!hasDatabase)('the migration that makes a greeting its own order (#1086)', () => {
  const database = `restro_greet_${randomUUID().replaceAll('-', '').slice(0, 12)}`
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

  /** A request as the service path wrote one before this migration. */
  const insertOldRequest = (
    id: string,
    kind: string,
    songId: string | null,
    greeting: { text: string; state: string; resent?: boolean; by?: string } | null,
  ) =>
    client.query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, guest_name,
          greeting_text, greeting_state, greeting_by, greeting_at, greeting_resent, status, is_free,
          amount_minor, currency, source, actor, job_id)
       values ($1, 'org_x', 'vn_x', '${DAY}', $2, $3, $4, 'Ana', $5, $6, $7,
               case when $7::text is null then null else now() end, $8, 'waiting', true, 0, 'EUR',
               'restro', 'guest', 'test-seed')`,
      [
        id,
        kind,
        songId,
        hashOf(1),
        greeting?.text ?? null,
        greeting?.state ?? null,
        greeting?.by ?? null,
        greeting?.resent ?? false,
      ],
    )

  /** A request of the new shape, for the checks: every column the table requires, and no more. */
  const insertRequest = (
    columns: Readonly<Record<string, string | null | boolean | number>>,
  ): Promise<unknown> => {
    const row: Record<string, string | null | boolean | number> = {
      tenant_id: 'org_x',
      venue_id: 'vn_x',
      service_date: DAY,
      guest_session_hash: hashOf(2),
      status: 'waiting',
      is_free: true,
      amount_minor: 0,
      currency: 'EUR',
      source: 'restro',
      actor: 'guest',
      job_id: 'test-check',
      ...columns,
    }
    const names = Object.keys(row)
    const places = names.map((_, n) => `$${n + 1}`).join(', ')
    return client.query(
      `insert into restro.song_requests (${names.join(', ')}) values (${places})`,
      Object.values(row),
    )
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
    await client.query('set session_replication_role = replica')
    // The three shapes the old model allowed, and the one the clean-up must not touch. The tied
    // greeting is marked resent on purpose: `song_requests_greeting_resent` let a row be resent
    // only while it had words, so a clean-up that cleared the words under it would abort.
    await insertOldRequest(TIED, 'song', 'sg_a', {
      text: 'Happy birthday, Mira',
      state: 'waiting',
      resent: true,
    })
    await insertOldRequest(GREETING, 'greeting', null, {
      text: 'Hello to the window table',
      state: 'approved',
      by: 'user:dj',
    })
    await insertOldRequest(PLAIN, 'song', 'sg_b', null)
    await client.query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
          amount_minor, payment_id, greeting_minor, greeting_text, greeting_state, source, actor,
          job_id)
       values ('sb_aaaaaaaaaaaaaaaaaaaaaa', 'org_x', 'vn_x', $1, $2, 'Boyan', false, 800,
               'py_aaaaaaaaaaaaaaaaaaaaaa', 300, 'For Maria', 'waiting', 'restro', 'guest',
               'test-seed')`,
      [TIED, hashOf(3)],
    )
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

  it('clears the words a song row may no longer carry, and leaves the rest of that row alone', async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      `select id, kind, song_id, greeting_text, attached_to_id, status, guest_name, is_free, actor
         from restro.song_requests where id = $1`,
      [TIED],
    )
    expect(rows[0]).toEqual({
      id: TIED,
      kind: 'song',
      song_id: 'sg_a',
      greeting_text: null,
      attached_to_id: null,
      status: 'waiting',
      guest_name: 'Ana',
      is_free: true,
      actor: 'guest',
    })
  })

  it('leaves a greeting of the old shape its words, and makes no order of it', async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      `select greeting_text, attached_to_id, status from restro.song_requests where id = $1`,
      [GREETING],
    )
    // No backfill: the words are still there, it is still waiting, and it names no song.
    expect(rows[0]).toEqual({
      greeting_text: 'Hello to the window table',
      attached_to_id: null,
      status: 'waiting',
    })
    const plain = await client.query<Record<string, unknown>>(
      `select song_id, greeting_text from restro.song_requests where id = $1`,
      [PLAIN],
    )
    expect(plain.rows[0]).toEqual({ song_id: 'sg_b', greeting_text: null })
  })

  it('takes the greeting’s own state columns off both tables, and keeps the words and the money', async () => {
    const columnsOf = async (table: string) =>
      (
        await client.query<{ column_name: string }>(
          `select column_name from information_schema.columns
             where table_schema = 'restro' and table_name = $1`,
          [table],
        )
      ).rows.map((row) => row.column_name)
    const requests = await columnsOf('song_requests')
    expect(requests).toContain('greeting_text')
    expect(requests).toContain('attached_to_id')
    for (const gone of ['greeting_state', 'greeting_by', 'greeting_at', 'greeting_resent']) {
      expect(requests).not.toContain(gone)
    }
    const supports = await columnsOf('song_supports')
    // What a hold was for is a record of money, and it stays (D203).
    expect(supports).toContain('greeting_minor')
    for (const gone of [
      'greeting_text',
      'greeting_state',
      'greeting_by',
      'greeting_at',
      'greeting_resent',
    ]) {
      expect(supports).not.toContain(gone)
    }
    const { rows } = await client.query<{ greeting_minor: number }>(
      'select greeting_minor::int as greeting_minor from restro.song_supports',
    )
    expect(rows).toEqual([{ greeting_minor: 300 }])
  })

  it('leaves the table forcing row-level security after the clean-up', async () => {
    const { rows } = await client.query<{ relforcerowsecurity: boolean; relrowsecurity: boolean }>(
      `select relrowsecurity, relforcerowsecurity from pg_class
         where oid = 'restro.song_requests'::regclass`,
    )
    expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true })
  })

  it('indexes the greetings of one song, and only the rows that name one', async () => {
    const { rows } = await client.query<{ indexdef: string }>(
      `select indexdef from pg_indexes
         where schemaname = 'restro' and indexname = 'song_requests_attached_to_idx'`,
    )
    expect(rows[0]?.indexdef).toMatch(/\(tenant_id, attached_to_id\)/)
    expect(rows[0]?.indexdef).toMatch(/WHERE \(attached_to_id IS NOT NULL\)/)
  })

  it('refuses a song that carries a greeting’s words, and a greeting that carries none', async () => {
    await expect(
      insertRequest({
        id: 'sq_WordsOnSong',
        kind: 'song',
        song_id: 'sg_c',
        greeting_text: 'Happy birthday, Mira',
      }),
    ).rejects.toThrow(/song_requests_song_or_greeting/)
    await expect(
      insertRequest({ id: 'sq_NoWords', kind: 'greeting', song_id: null, greeting_text: null }),
    ).rejects.toThrow(/song_requests_song_or_greeting/)
    await expect(
      insertRequest({
        id: 'sq_GreetingSong',
        kind: 'greeting',
        song_id: 'sg_c',
        greeting_text: 'Happy birthday, Mira',
      }),
    ).rejects.toThrow(/song_requests_song_or_greeting/)
  })

  it('takes a greeting order, with and without the song it is to be read with', async () => {
    await insertRequest({
      id: 'sq_Alone',
      kind: 'greeting',
      song_id: null,
      greeting_text: 'Cheers from the back room',
    })
    await insertRequest({
      id: 'sq_WithSong',
      kind: 'greeting',
      song_id: null,
      greeting_text: 'For Maria, with love',
      attached_to_id: PLAIN,
    })
    const { rows } = await client.query<{ attached_to_id: string | null }>(
      `select attached_to_id from restro.song_requests where id in ('sq_Alone', 'sq_WithSong')
         order by id`,
    )
    expect(rows).toEqual([{ attached_to_id: null }, { attached_to_id: PLAIN }])
  })

  it('refuses an attachment that is not one of our request ids', async () => {
    await expect(
      insertRequest({
        id: 'sq_BadId',
        kind: 'greeting',
        song_id: null,
        greeting_text: 'For Maria, with love',
        attached_to_id: 'sg_a',
      }),
    ).rejects.toThrow(/song_requests_attached_to_id_format/)
  })

  it('refuses an attachment on anything but a greeting', async () => {
    await expect(
      insertRequest({
        id: 'sq_SongAttached',
        kind: 'song',
        song_id: 'sg_d',
        attached_to_id: PLAIN,
      }),
    ).rejects.toThrow(/song_requests_attached_to_greeting/)
  })

  it('refuses a greeting read with itself', async () => {
    await expect(
      insertRequest({
        id: 'sq_Self',
        kind: 'greeting',
        song_id: null,
        greeting_text: 'For Maria, with love',
        attached_to_id: 'sq_Self',
      }),
    ).rejects.toThrow(/song_requests_attached_to_not_self/)
  })
})
