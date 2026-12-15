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
//   - **a hold taken for words this migration throws away is not charged for them** (step 2b):
//     the greeting's share comes out of an open hold where the song's price is left to carry it,
//     and the backing is taken back where the whole hold was the greeting's; a payment already
//     settled and a greeting order's own hold are left exactly as they are;
//   - every check the migration adds or replaces refuses what it is there to refuse, by name.
//
// It is replayed twice: by a superuser, as a developer's machine and CI have, and by an owner that
// cannot bypass row-level security, as a hosted database has (`packages/db/CLAUDE.md`, Backfills;
// `backfill-owner-migration.test.ts` holds the same pair for 0029 and 0037). The second is what
// makes step 2b's `NO FORCE` wrap worth anything: under forced row-level security that owner
// matches no row, so a wrap that closes before the step leaves the money exactly as it was and
// says nothing about it. The seed and every reading of the result run as the superuser either way.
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
/** The four backings of the seed, each with a hold of its own at the provider. */
const TIED_BACKING = 'sb_aaaaaaaaaaaaaaaaaaaaaa'
const WORDS_BACKING = 'sb_bbbbbbbbbbbbbbbbbbbbbb'
const TAKEN_BACKING = 'sb_cccccccccccccccccccccc'
const GREETING_BACKING = 'sb_dddddddddddddddddddddd'

describe.skipIf(!hasDatabase).each([
  { owner: 'a superuser', bypasses: true },
  { owner: 'an owner that cannot bypass row-level security', bypasses: false },
])('the migration that makes a greeting its own order, replayed by $owner', ({ bypasses }) => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const database = `restro_greet_${suffix}`
  const role = `restro_greet_${suffix}`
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

  /**
   * One guest's backing and the hold behind it, as the service path wrote them before this
   * migration: the backing names its payment, and the payment is open (`held`) or already taken
   * (`captured`, which is final, so it carries `settled_at`).
   */
  const insertOldSupport = async (
    id: string,
    requestId: string,
    guest: number,
    amountMinor: number,
    greetingMinor: number,
    state: 'held' | 'captured',
  ) => {
    const paymentId = `py_${id.slice(3)}`
    const taken = state === 'captured'
    await client.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, song_request_id, service_date, kind, state, handle_hash,
          amount_minor, captured_minor, currency, provider_kind, settled_at, retain_until,
          source, actor, job_id)
       values ($1, 'org_x', 'vn_x', $2, '${DAY}', 'song_request', $3, $4, $5::bigint,
               $6::bigint, 'EUR', 'sim-pay', $7::timestamptz, $7::timestamptz,
               'restro', 'guest', 'test-seed')`,
      [
        paymentId,
        requestId,
        state,
        hashOf(guest),
        amountMinor,
        taken ? amountMinor : null,
        taken ? new Date().toISOString() : null,
      ],
    )
    await client.query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, guest_name, is_free,
          amount_minor, payment_id, greeting_minor, greeting_text, greeting_state, source, actor,
          job_id)
       values ($1, 'org_x', 'vn_x', $2, $3, 'Boyan', false, $4::bigint, $5, $6::bigint,
               'For Maria', 'waiting', 'restro', 'guest', 'test-seed')`,
      [id, requestId, hashOf(guest), amountMinor, paymentId, greetingMinor],
    )
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ownerDatabaseUrl() })
    await admin.connect()
    if (bypasses) {
      await admin.query(`create database ${database}`)
    } else {
      // A scratch role for this test only: nothing in the app uses an owner like it. It is also
      // allowed to set `session_replication_role`, which the replay below needs. It still cannot
      // bypass row-level security -- the whole point of the replay -- and the first test proves it.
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
    // The four holds of the old model, each a real payment row: a backing's money is what its
    // payment holds, so a bare backing would prove nothing about the case this is for.
    //   the asker of a song who added words:   800 held, 300 of it the greeting's
    //   a guest who bought words on a song the DJ already had (D200): 400 held, all of it words
    //   the same, already captured: money taken before this deploy, which is never rewritten
    //   a greeting of the old shape, whose words this migration keeps: its hold stands
    await insertOldSupport(TIED_BACKING, TIED, 3, 800, 300, 'held')
    await insertOldSupport(WORDS_BACKING, PLAIN, 4, 400, 400, 'held')
    await insertOldSupport(TAKEN_BACKING, PLAIN, 5, 800, 300, 'captured')
    await insertOldSupport(GREETING_BACKING, GREETING, 6, 300, 300, 'held')
    // `supporters` is the count of the guests standing behind a song (D166), and two stand behind
    // the plain one: the guest who bought words on it, and the guest whose money was already
    // taken. Step 2b takes the first of those backings back, so the count comes down with it.
    await client.query('update restro.song_requests set supporters = 2 where id = $1', [PLAIN])
    // The rows above name a venue and a tenant that do not exist, which the seed can write only
    // because foreign keys are off on its own session. Step 2b updates `song_requests`, and that
    // fires the table's own foreign-key check, so the replay needs the trigger setting the
    // superuser's run already has: where `owner` is `client`, the line before the seed set it for
    // both. Triggers are not row-level security -- the owner stays subject to every policy, which
    // is what this replay is for.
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
    // The column is still there and still carries what a hold was for, read here off the one
    // backing step 2b leaves untouched; what it does to the others is the money test below.
    const { rows } = await client.query<{ greeting_minor: number }>(
      'select greeting_minor::int as greeting_minor from restro.song_supports where id = $1',
      [GREETING_BACKING],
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

  it('takes the greeting’s share out of an open hold, and leaves the rest of the money alone', async () => {
    const { rows } = await client.query<Record<string, unknown>>(
      `select s.id, s.amount_minor::int as amount, s.greeting_minor::int as greeting,
              s.withdrawn_at is not null as withdrawn, p.state as payment_state,
              p.amount_minor::int as held
         from restro.song_supports s
         join restro.payments p on p.id = s.payment_id
        order by s.id`,
    )
    expect(rows).toEqual([
      // The asker of a song who added words: the greeting's 300 comes out and the song's own price
      // carries the hold. The hold at the provider is untouched — a capture below it is what the
      // old code took for a greeting the DJ refused, so this is that capture and not a new rule.
      {
        id: TIED_BACKING,
        amount: 500,
        greeting: 0,
        withdrawn: false,
        payment_state: 'held',
        held: 800,
      },
      // Words on a song the DJ already had (D200): the whole hold was the greeting's, so it cannot
      // be reduced and the backing is taken back instead. From here it is the existing path's:
      // `songPaymentStep` releases a withdrawn backing's hold whatever the request does next, and
      // the payment recovery looks at a payment whose backing carries `withdrawn_at`.
      {
        id: WORDS_BACKING,
        amount: 400,
        greeting: 400,
        withdrawn: true,
        payment_state: 'held',
        held: 400,
      },
      // Money already taken is history: a settled payment is never rewritten, greeting's share and
      // all.
      {
        id: TAKEN_BACKING,
        amount: 800,
        greeting: 300,
        withdrawn: false,
        payment_state: 'captured',
        held: 800,
      },
      // A greeting of the old shape keeps its words, so its hold buys exactly what it bought
      // before: nothing of it is given back, and the backing stands.
      {
        id: GREETING_BACKING,
        amount: 300,
        greeting: 300,
        withdrawn: false,
        payment_state: 'held',
        held: 300,
      },
    ])
    // A backing taken back is one guest fewer behind the song. `supporters` is what the queue is
    // ordered by (D166), so a row withdrawn here without the count coming down would hold the song
    // above songs that really do have more guests behind them.
    const counts = await client.query<{ id: string; supporters: number }>(
      'select id, supporters from restro.song_requests where id = any($1) order by id',
      [[GREETING, PLAIN, TIED]],
    )
    expect(counts.rows).toEqual([
      { id: GREETING, supporters: 1 },
      { id: PLAIN, supporters: 1 },
      { id: TIED, supporters: 1 },
    ])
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
