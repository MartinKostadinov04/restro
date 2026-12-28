// The one-time copy of the old database into the new one (D216, ../scripts/copy-database.ts), on
// scratch databases of its own: what it must bring, and every way it must stop. The whole journey
// with the staging containers is rehearsed in CI (.github/workflows/images.yml, "staging-database").
// Needs pg_dump and pg_restore 17: on the PATH, or PG_DUMP_PATH with pg_restore beside it.
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  COPIED_SCHEMAS,
  type CopyOptions,
  CopyRefused,
  copyDatabase,
  copyLockName,
  REQUIRED_SINCE,
  REQUIRED_TABLES,
} from '../scripts/copy-database.ts'
import { onDatabase, withClient } from '../scripts/lib/connection.ts'
import { differences, speakAlike, takePicture } from '../scripts/lib/database-picture.ts'

import { appDatabaseUrl, hasDatabase, ownerDatabaseUrl } from './database'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
const pgDump = process.env.PG_DUMP_PATH || 'pg_dump'
const pgRestore = process.env.PG_DUMP_PATH
  ? join(dirname(pgDump), `pg_restore${extname(pgDump)}`)
  : 'pg_restore'
/** A row's content that must never reach a log. */
const PRIVATE = 'Именно това име не бива да се вижда'

describe.skipIf(!hasDatabase)('the one-time copy of the old database', () => {
  const base = `restro_up1351_${randomUUID().replaceAll('-', '').slice(0, 10)}`
  const oldName = `${base}_old`
  const newName = `${base}_new`
  const made = new Set<string>()
  let admin: pg.Client
  let lines: string[] = []

  const old = () => onDatabase(ownerDatabaseUrl(), oldName)
  const fresh = () => onDatabase(ownerDatabaseUrl(), newName)
  const copy = (options: Partial<CopyOptions> = {}) =>
    copyDatabase({
      from: old(),
      to: fresh(),
      pgDump: [pgDump],
      pgRestore: [pgRestore],
      log: (line) => lines.push(line),
      ...options,
    })
  /** The refusal's words; fails when the copy went through or failed in words of its own. */
  const refusal = async (options: Partial<CopyOptions> = {}): Promise<string> => {
    const error = await copy(options).then(
      () => new Error('it was copied'),
      (failed: unknown) => failed,
    )
    expect(error).toBeInstanceOf(CopyRefused)
    return (error as Error).message
  }

  async function create(name: string, template?: string): Promise<void> {
    made.add(name)
    await admin.query(`create database ${name}${template ? ` template ${template}` : ''}`)
  }
  async function databases(): Promise<string[]> {
    const { rows } = await admin.query<{ datname: string }>(
      `select datname from pg_database where starts_with(datname, $1) order by 1`,
      [newName],
    )
    return rows.map((row) => row.datname.slice(newName.length))
  }
  const update = (client: pg.Client, migrationsFolder = MIGRATIONS) =>
    migrate(drizzle({ client }), {
      migrationsFolder,
      migrationsSchema: 'drizzle',
      migrationsTable: '__drizzle_migrations',
    })
  /** Brings a database only as far as `last`, as an older version of Restro would have. */
  async function updateUntil(client: pg.Client, last: string): Promise<void> {
    const folder = await mkdtemp(join(tmpdir(), 'restro-older-'))
    try {
      await cp(MIGRATIONS, folder, { recursive: true })
      const file = join(folder, 'meta', '_journal.json')
      const journal = JSON.parse(await readFile(file, 'utf8')) as { entries: { tag: string }[] }
      const at = journal.entries.findIndex(({ tag }) => tag === last)
      expect(at, last).toBeGreaterThan(-1)
      journal.entries.length = at + 1
      await writeFile(file, JSON.stringify(journal))
      await update(client, folder)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }
  const schemasOf = (url: string) =>
    withClient(url, 'restro-db-test', async (client) => {
      const { rows } = await client.query<{ nspname: string }>(
        `select nspname from pg_namespace where nspname !~ '^pg_'
          and nspname not in ('information_schema', 'public') order by 1`,
      )
      return rows.map((row) => row.nspname)
    })
  const pictureOf = (url: string) =>
    withClient(url, 'restro-db-test', async (client) => {
      await client.query('begin read only')
      await speakAlike(client)
      return await takePicture(client, COPIED_SCHEMAS)
    })

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: onDatabase(ownerDatabaseUrl(), 'postgres') })
    await admin.connect()
    await create(oldName)
    await withClient(old(), 'restro-db-test', async (client) => {
      await update(client)
      await client.query(
        `insert into restro.tenants (id, name) select 'tn_' || n, $1 || n from generate_series(1, 5) n`,
        [PRIVATE],
      )
      // A value `t::text` and the dump both have to bring through unharmed, and the job queue's
      // own tables, which stay behind.
      await client.query(`update restro.tenants set name = E'\\\\ "x"\\n,\\t' where id = 'tn_2'`)
      await client.query('create table pgboss.job (id int); insert into pgboss.job values (1)')
    })
  }, 180_000)

  afterEach(async () => {
    lines = []
    for (const end of ['', '_incoming', '_empty']) {
      await admin.query(`drop database if exists ${newName}${end} with (force)`)
    }
  }, 60_000)

  afterAll(async () => {
    for (const name of made) {
      await admin.query(`drop database if exists ${name} with (force)`)
    }
    await admin.end()
  }, 60_000)

  it('brings every table across equal, and nothing of the old one’s owners, rights or queue', async () => {
    await create(newName)
    const before = await pictureOf(old())
    await withClient(old(), 'restro-db-test', (client) =>
      client.query('grant select on restro.tenants to public'),
    )

    await expect(copy()).resolves.toBe('copied')

    const now = await pictureOf(fresh())
    expect(differences(before, now)).toEqual([])
    expect(now.tables.get('restro.tenants')?.rows).toBe('5')
    for (const table of REQUIRED_TABLES) expect(now.tables.has(table), table).toBe(true)
    expect(await schemasOf(fresh())).toEqual(['drizzle', 'pgboss', 'restro'])
    await withClient(fresh(), 'restro-db-test', async (client) => {
      const queue = await client.query(
        `select 1 from pg_class where relnamespace = 'pgboss'::regnamespace`,
      )
      expect(queue.rowCount).toBe(0)
      const granted = await client.query(
        `select relname from pg_class c, aclexplode(c.relacl) a
          where c.relnamespace in ('restro'::regnamespace, 'drizzle'::regnamespace)
            and a.grantee <> c.relowner`,
      )
      expect(granted.rows).toEqual([])
    })
    // The old one is as it was, and the scratch databases are gone.
    expect(differences(before, await pictureOf(old()))).toEqual([])
    expect(await databases()).toEqual([''])
    // The log says what was compared, and holds no row and no connection string.
    const log = lines.join('\n')
    expect(log).toContain('copy: restro.tenants: 5 rows, equal on both sides.')
    expect(log).not.toContain(PRIVATE)
    expect(log).not.toMatch(/postgres:\/\/|localhost|127\.0\.0\.1/)
  }, 120_000)

  it('never runs twice: a finished copy is left alone, whatever was written since', async () => {
    await create(newName)
    await copy()
    await withClient(fresh(), 'restro-db-test', (client) =>
      client.query(`insert into restro.tenants (id, name) values ('tn_new', 'since')`),
    )
    await expect(copy()).resolves.toBe('already copied')
    expect((await pictureOf(fresh())).tables.get('restro.tenants')?.rows).toBe('6')
  }, 120_000)

  it('refuses a database that already holds something, and leaves it alone', async () => {
    await create(newName, oldName)
    expect(await refusal()).toMatch(/not empty/)
    expect(await databases()).toEqual([''])
    expect(differences(await pictureOf(old()), await pictureOf(fresh()))).toEqual([])

    await admin.query(`drop database ${newName}`)
    await create(newName)
    await withClient(fresh(), 'restro-db-test', (client) =>
      client.query('create table public.anything (id int)'),
    )
    expect(await refusal()).toMatch(/not empty/)
  }, 60_000)

  it('refuses while another copy into the same database is running', async () => {
    await create(newName)
    await admin.query('select pg_advisory_lock(hashtext($1))', [copyLockName(newName)])
    try {
      expect(await refusal()).toMatch(/Another copy is running/)
    } finally {
      await admin.query('select pg_advisory_unlock(hashtext($1))', [copyLockName(newName)])
    }
    expect(await databases()).toEqual([''])
  }, 60_000)

  it('fails when its login may not see every row, instead of copying part', async () => {
    await create(newName)
    await withClient(old(), 'restro-db-test', async (client) => {
      for (const schema of COPIED_SCHEMAS) {
        await client.query(`grant usage on schema ${schema} to restro_app`)
        await client.query(`grant select on all tables in schema ${schema} to restro_app`)
        await client.query(`grant select on all sequences in schema ${schema} to restro_app`)
      }
    })
    const from = onDatabase(appDatabaseUrl(), oldName)
    expect(await refusal({ from })).toMatch(/may not read everything.*42501/)
    expect(await databases()).toEqual([''])
    expect(await schemasOf(fresh())).toEqual([])
  }, 60_000)

  it.each<[string, Partial<CopyOptions>, RegExp]>([
    [
      'the dump stops halfway',
      { pgDump: [process.execPath, '-e', 'process.exit(1)', '--'] },
      /pg_dump/,
    ],
    [
      'the restore stops halfway',
      {
        pgRestore: [
          process.execPath,
          '-e',
          'process.stdin.once("data", () => process.exit(1))',
          '--',
        ],
      },
      /pg_restore/,
    ],
    ['the program is not there', { pgDump: ['restro-no-such-program'] }, /not installed/],
    [
      'the restore says it worked and did nothing',
      { pgRestore: [process.execPath, '-e', 'process.stdin.resume()', '--'] },
      /not equal/,
    ],
  ])(
    'leaves the new database empty when %s',
    async (_, options, words) => {
      await create(newName)
      expect(await refusal(options)).toMatch(words)
      expect(await databases()).toEqual([''])
      expect(await schemasOf(fresh())).toEqual([])
    },
    60_000,
  )

  // On Linux a dump whose reader is gone may end without a word; Windows has no such signal.
  it.skipIf(process.platform === 'win32')(
    'names the restore when the dump was ended by the closed pipe',
    async () => {
      await create(newName)
      const words = await refusal({
        pgDump: ['/bin/sh', '-c', 'kill -PIPE $$', '--'],
        pgRestore: [process.execPath, '-e', 'process.exit(1)', '--'],
      })
      expect(words).toMatch(/pg_restore/)
      expect(await databases()).toEqual([''])
    },
    60_000,
  )

  it('starts over after a copy that was cut off, and never takes it for a finished one', async () => {
    await create(newName)
    // What a killed copy leaves: the second database, filled but not compared.
    await create(`${newName}_incoming`, oldName)
    await withClient(onDatabase(fresh(), `${newName}_incoming`), 'restro-db-test', (client) =>
      client.query(`delete from restro.tenants where id = 'tn_1'`),
    )
    expect(await schemasOf(fresh())).toEqual([])
    await expect(copy()).resolves.toBe('copied')
    expect((await pictureOf(fresh())).tables.get('restro.tenants')?.rows).toBe('5')
    expect(await databases()).toEqual([''])
  }, 120_000)

  it('refuses an old database that is not a whole Restro database', async () => {
    await create(newName)
    const half = `${base}_half`
    await create(half, oldName)
    await withClient(onDatabase(old(), half), 'restro-db-test', (client) =>
      client.query('drop table restro.role_assignments cascade'),
    )
    expect(await refusal({ from: onDatabase(old(), half) })).toMatch(/restro\.role_assignments/)
    expect(await databases()).toEqual([''])
  }, 60_000)

  it('copies a database from before the roles’ own tables, and the later updates finish it', async () => {
    await create(newName)
    const older = `${base}_older`
    await create(older)
    await withClient(onDatabase(old(), older), 'restro-db-test', async (client) => {
      // What staging held on the day of its move.
      await updateUntil(client, '0089_songs_checks_that_run')
      // An organisation has an owner, and the update that moves the roles refuses one without.
      await client.query(`
        insert into restro.tenants (id, name) values ('tn_1', 'Club');
        insert into restro.auth_organization (id, name, slug) values ('tn_1', 'Club', 'club');
        insert into restro.auth_user (id, name, email) values ('user_1', 'Ana', 'ana@example.test');
        insert into restro.auth_member (id, organization_id, user_id, role)
          values ('member_1', 'tn_1', 'user_1', 'owner');`)
    })

    await expect(copy({ from: onDatabase(old(), older) })).resolves.toBe('copied')
    expect((await pictureOf(fresh())).tables.has('restro.roles')).toBe(false)

    const owners = await withClient(fresh(), 'restro-db-test', async (client) => {
      await update(client)
      const { rows } = await client.query(
        `select s.user_id from restro.role_assignments a
          join restro.roles r on r.id = a.role_id and r.kind = 'owner'
          join restro.staff_members s on s.id = a.staff_member_id`,
      )
      return rows
    })
    expect(owners).toEqual([{ user_id: 'user_1' }])
    const now = await pictureOf(fresh())
    expect(now.definitions).toEqual((await pictureOf(old())).definitions)
    for (const table of REQUIRED_SINCE.tables) expect(now.tables.has(table), table).toBe(true)
    expect(now.tables.get('restro.tenants')?.rows).toBe('1')
  }, 180_000)

  it('still refuses a database without the roles’ tables when it says it has had that update', async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: { tag: string; when: number }[] }
    expect(journal.entries.find(({ tag }) => tag === REQUIRED_SINCE.update)?.when).toBe(
      REQUIRED_SINCE.when,
    )
    await create(newName)
    const half = `${base}_without`
    await create(half, oldName)
    // The last update it knows of is the very one that makes them; then a list with nothing in it.
    for (const later of [REQUIRED_SINCE.when, 0]) {
      await withClient(onDatabase(old(), half), 'restro-db-test', async (client) => {
        await client.query('drop table if exists restro.role_assignments, restro.roles cascade')
        await client.query('delete from drizzle.__drizzle_migrations where created_at > $1', [
          later,
        ])
      })
      expect(await refusal({ from: onDatabase(old(), half) })).toMatch(
        /no restro\.role_assignments, restro\.roles/,
      )
    }
    expect(await databases()).toEqual([''])
  }, 60_000)

  it('refuses an old address whose certificate would not be verified', async () => {
    const outside = 'postgres://someone:a-password@db.example.com:5432/postgres'
    for (const from of [
      outside,
      `${outside}?sslmode=require`,
      `${outside}?sslmode=verify-full`,
      `${outside}?sslmode=verify-full&sslrootcert=/tmp/ca.crt&options=-c`,
      'https://db.example.com/',
      'not a url',
      'postgres://db.example.com/postgres',
    ]) {
      const words = await refusal({ from })
      expect(words).toMatch(/DATABASE_COPY_FROM/)
      expect(words).not.toMatch(/a-password|someone|example\.com/)
    }
  })

  it('says in plain words that the old database could not be reached', async () => {
    await create(newName)
    const wrong = new URL(old())
    wrong.password = 'not-the-password-0123456789'
    const words = await refusal({ from: wrong.toString() })
    expect(words).toMatch(/could not be read: the user name or the password is wrong/)
    expect(words).not.toContain('not-the-password')
    expect(await refusal({ from: onDatabase(old(), `${base}_none`) })).toMatch(
      /no database of that/,
    )
  }, 60_000)

  it('sees a changed row, a lost row, a moved sequence and a lost rule', async () => {
    const other = `${base}_other`
    await create(other, oldName)
    const url = onDatabase(old(), other)
    await withClient(url, 'restro-db-test', async (client) => {
      await client.query(`update restro.tenants set name = 'changed' where id = 'tn_1'`)
      await client.query(`delete from drizzle.__drizzle_migrations where id = 1`)
      await client.query(`select nextval('drizzle.__drizzle_migrations_id_seq')`)
      await client.query('alter table restro.venues no force row level security')
    })
    const found = differences(await pictureOf(old()), await pictureOf(url))
    expect(found).toHaveLength(4)
    expect(found.join('\n')).toMatch(/restro\.tenants has as many rows \(5\) but not the same/)
    expect(found.join('\n')).toMatch(/__drizzle_migrations has \d+ rows, the old database has/)
    expect(found.join('\n')).toMatch(
      /sequence drizzle\.__drizzle_migrations_id_seq is not the same/,
    )
    expect(found.join('\n')).toMatch(/table restro\.venues is not the same/)
    expect(found.join('\n')).not.toContain(PRIVATE)
  }, 60_000)
})
