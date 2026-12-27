// The one-time copy of an old database into our own Postgres (D216, docs/runbooks/staging-database-move.md).
// Owner-only code, run by ./update-database.ts when DATABASE_COPY_FROM names the old database.
//
// What it promises:
// - It never writes to the old database: one read-only transaction, and `pg_dump` on its snapshot.
// - It fills a second database beside the real one (`<name>_incoming`), compares the two sides table
//   by table, and only then gives it the real one's name, in one transaction. Stopped at any moment,
//   the real database is still empty, so an unfinished copy can never be taken for a finished one.
// - It runs once: the copied database carries a mark, and a database that holds anything without
//   that mark is refused.
// - Rows a login may not see make it fail (`row_security = off`), never a smaller copy.
// - No owner and no grant comes across: `pnpm db:roles` gives the rights afterwards.
// - Its output is table names, row counts and plain sentences: no connection string, no row.
import { spawn } from 'node:child_process'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import type pg from 'pg'

import {
  databaseNameOf,
  libpqEnvironment,
  onDatabase,
  plainFailureWithCode,
  withClient,
} from './lib/connection.ts'
import {
  type DatabasePicture,
  differences,
  speakAlike,
  takePicture,
} from './lib/database-picture.ts'
import { isLocalTarget } from './lib/target.ts'

/** `restro` is the data; `drizzle` is the list of migrations already applied to it. */
export const COPIED_SCHEMAS = ['restro', 'drizzle'] as const

/**
 * The job queue's schema. It is not copied: pg-boss makes its own tables in it when the worker
 * starts. Migration 0001 made the schema itself, and will not run again on a copied database.
 */
const QUEUE_SCHEMA = 'pgboss'

/**
 * Who may do what, how they sign in, what was recorded about it, and which updates have run: a copy
 * without one of these tables is refused.
 */
export const REQUIRED_TABLES = [
  'drizzle.__drizzle_migrations',
  'restro.auth_account',
  'restro.auth_member',
  'restro.auth_organization',
  'restro.auth_session',
  'restro.auth_user',
  'restro.auth_verification',
  'restro.device_pairing_codes',
  'restro.events',
  'restro.log_entries',
  'restro.operators',
  'restro.shared_devices',
  'restro.staff_assignments',
  'restro.staff_members',
  'restro.tenants',
  'restro.venue_roles',
  'restro.venues',
] as const

/**
 * Tables as important as those above that a later update made. The old database may be older than
 * the code that copies it: it lacks them rightly until that update has run on it, and the updates
 * after the copy make them. From that update on, a copy without them is refused like any other.
 */
export const REQUIRED_SINCE = {
  update: '0093_organization_roles',
  /** The update's `when` in migrations/meta/_journal.json, which the database keeps as `created_at`. */
  when: 1798057881228,
  tables: ['restro.role_assignments', 'restro.roles'],
} as const

const APPLICATION = 'restro-db-copy'
const MARK = 'restro: copied from the old database, compared and finished at '
/** Held for one new database, so two copies into the same one cannot run together. */
export const copyLockName = (database: string): string => `restro:db:copy:${database}`
/** What a child process may see of our environment: enough to run, and none of the secrets. */
const CHILD_ENV_ALLOWED = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']

/** A refusal or a failure said in plain words: its message is safe to print as it is. */
export class CopyRefused extends Error {
  override name = 'CopyRefused'
}

export interface CopyOptions {
  /** The old database (DATABASE_COPY_FROM). Only ever read. */
  from: string
  /** The new, empty one, as the migration owner (DATABASE_URL_OWNER). */
  to: string
  /** The PostgreSQL programs, each with any arguments that come first. */
  pgDump?: readonly string[]
  pgRestore?: readonly string[]
  log?: (line: string) => void
}

export type CopyOutcome = 'copied' | 'already copied'

/** Copies the old database into the empty new one, or explains why it did not. */
export async function copyDatabase(options: CopyOptions): Promise<CopyOutcome> {
  const { from, to, log = console.log } = options
  assertOldDatabaseUrl(from)
  const name = databaseNameOf(to)
  const incoming = `${name}_incoming`
  const emptied = `${name}_empty`

  return await withClient(onDatabase(to, 'postgres'), APPLICATION, async (server) => {
    const lock = await server.query<{ held: boolean }>(
      'select pg_try_advisory_lock(hashtext($1)) as held',
      [copyLockName(name)],
    )
    if (lock.rows[0]?.held !== true) {
      throw new CopyRefused('Another copy is running right now. Nothing was changed.')
    }
    const drop = (database: string) =>
      server.query(`drop database if exists ${server.escapeIdentifier(database)}`)

    if (await isMarkedCopied(server, name)) {
      await drop(emptied)
      return 'already copied'
    }
    await assertEmpty(to)

    // Left behind by a copy that was stopped: never finished, so never of any use.
    await drop(incoming)
    await drop(emptied)
    await server.query(`create database ${server.escapeIdentifier(incoming)}`)
    try {
      await fill(options, onDatabase(to, incoming), log)
    } catch (error) {
      await drop(incoming).catch(() => undefined)
      throw error
    }

    // The mark goes on before the name does, so no database called `name` holds a copy without it.
    const mark = server.escapeLiteral(`${MARK}${new Date().toISOString()}`)
    await server.query(`comment on database ${server.escapeIdentifier(incoming)} is ${mark}`)
    await server.query('begin')
    await server.query(
      `alter database ${server.escapeIdentifier(name)} rename to ${server.escapeIdentifier(emptied)}`,
    )
    await server.query(
      `alter database ${server.escapeIdentifier(incoming)} rename to ${server.escapeIdentifier(name)}`,
    )
    await server.query('commit')
    await drop(emptied)
    return 'copied'
  })
}

/** The old database is reached over the internet: its certificate is always verified. */
function assertOldDatabaseUrl(from: string): void {
  let url: URL
  try {
    url = new URL(from)
  } catch {
    throw new CopyRefused('DATABASE_COPY_FROM is not a postgres:// connection string.')
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new CopyRefused('DATABASE_COPY_FROM is not a postgres:// connection string.')
  }
  for (const parameter of url.searchParams.keys()) {
    if (parameter !== 'sslmode' && parameter !== 'sslrootcert') {
      throw new CopyRefused(
        'DATABASE_COPY_FROM may end in sslmode and sslrootcert only; take anything else off it.',
      )
    }
  }
  if (url.username === '' || url.password === '' || databaseNameOf(from) === '') {
    throw new CopyRefused('DATABASE_COPY_FROM needs a user, a password and a database name.')
  }
  if (isLocalTarget(from)) return
  if (
    url.searchParams.get('sslmode') !== 'verify-full' ||
    (url.searchParams.get('sslrootcert') ?? '') === ''
  ) {
    throw new CopyRefused(
      'DATABASE_COPY_FROM must end in ?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt, ' +
        'and SUPABASE_CA_CERT must hold the old database’s certificate.',
    )
  }
}

async function isMarkedCopied(server: pg.Client, name: string): Promise<boolean> {
  const { rows } = await server.query<{ mark: string | null }>(
    `select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1`,
    [name],
  )
  return rows[0]?.mark?.startsWith(MARK) === true
}

/** The new database holds nothing at all: no schema of anybody's, nothing in `public`. */
async function assertEmpty(to: string): Promise<void> {
  const held = await withClient(to, APPLICATION, async (client) => {
    const { rows } = await client.query<{ held: string }>(
      `select nspname as held from pg_namespace
        where nspname !~ '^pg_' and nspname not in ('information_schema', 'public')
       union all
       select 'public.' || relname from pg_class where relnamespace = 'public'::regnamespace`,
    )
    return rows
  })
  if (held.length > 0) {
    throw new CopyRefused(
      'The new database is not empty, so nothing was copied into it and nothing was changed. ' +
        'If the copy was meant to run, follow "The new database already holds something" in ' +
        'docs/runbooks/staging-database-move.md; if not, take DATABASE_COPY_FROM away.',
    )
  }
}

/** Dumps the old database into `incoming` and proves the two equal. */
async function fill(
  options: CopyOptions,
  incoming: string,
  log: (line: string) => void,
): Promise<void> {
  const reading = 'The old database could not be read: '
  let was: DatabasePicture
  try {
    was = await withClient(options.from, APPLICATION, async (old) => {
      // One moment of the old database for the comparison and for the dump, and no writing.
      await old.query('begin transaction isolation level repeatable read, read only')
      await speakAlike(old)
      const picture = await takePicture(old, COPIED_SCHEMAS)
      const refuseWithout = (tables: readonly string[]) => {
        const missing = tables.filter((table) => !picture.tables.has(table))
        if (missing.length === 0) return
        throw new CopyRefused(
          `The old database has no ${missing.join(', ')}: it is not a whole Restro database.`,
        )
      }
      refuseWithout(REQUIRED_TABLES)
      // A list of updates with nothing in it says nothing about the database's age.
      const { rows } = await old.query<{ older: boolean | null }>(
        'select max(created_at) < $1 as older from drizzle.__drizzle_migrations',
        [REQUIRED_SINCE.when],
      )
      if (rows[0]?.older !== true) refuseWithout(REQUIRED_SINCE.tables)
      log(`copy: the old database was read: ${picture.tables.size} tables.`)
      const snapshot = await old.query<{ id: string }>('select pg_export_snapshot() as id')
      await transfer(options, incoming, snapshot.rows[0]?.id ?? '')
      await old.query('rollback')
      return picture
    })
  } catch (error) {
    if (error instanceof CopyRefused) throw error
    throw new CopyRefused(`${reading}${plainFailureWithCode(error)}. Nothing was copied.`)
  }

  const now = await withClient(incoming, APPLICATION, async (client) => {
    await client.query(`create schema if not exists ${QUEUE_SCHEMA}`)
    await client.query('begin transaction isolation level repeatable read, read only')
    await speakAlike(client)
    return await takePicture(client, COPIED_SCHEMAS)
  })
  const found = differences(was, now)
  if (found.length > 0) {
    for (const difference of found) log(`copy: DIFFERENT: ${difference}`)
    throw new CopyRefused(
      `The copy is not equal to the old database (${found.length} differences, listed above), ` +
        'so it was thrown away.',
    )
  }
  for (const [table, { rows }] of [...now.tables].sort(([a], [b]) => (a < b ? -1 : 1))) {
    log(`copy: ${table}: ${rows} rows, equal on both sides.`)
  }
  log(
    `copy: all ${now.tables.size} tables and ${now.definitions.size} definitions are equal on both sides.`,
  )
}

/** `pg_dump` of the old database, straight into `pg_restore`: nothing is written to a disk between. */
async function transfer(options: CopyOptions, incoming: string, snapshot: string): Promise<void> {
  const dump = run(options.pgDump ?? ['pg_dump'], options.from, [
    '--format=custom',
    '--no-password',
    '--no-owner',
    '--no-privileges',
    '--no-publications',
    '--no-subscriptions',
    '--no-security-labels',
    '--lock-wait-timeout=60s',
    `--snapshot=${snapshot}`,
    ...COPIED_SCHEMAS.map((schema) => `--schema=${schema}`),
  ])
  const restore = run(options.pgRestore ?? ['pg_restore'], incoming, [
    '--no-password',
    '--no-owner',
    '--no-privileges',
    '--single-transaction',
    '--exit-on-error',
    `--dbname=${databaseNameOf(incoming)}`,
  ])
  // The side that failed ends the other one's stream too; the exit codes say which it was.
  const moved = pipeline(dump.output, restore.input).catch(() => undefined)
  const [dumped, restored] = await Promise.all([dump.finished, restore.finished, moved])
  // One that stops breaks the other. A dump that could not write was cut off by the restore: it says
  // so, or on Linux is ended by SIGPIPE without a word. In any other case the dump is what failed.
  if (dumped !== null && (restored === null || !/could not write|SIGPIPE/i.test(dumped))) {
    throw new CopyRefused(
      `pg_dump could not read the old database${sentence(reasonOf(dumped))} Nothing was copied.`,
    )
  }
  if (restored !== null) {
    throw new CopyRefused(
      `pg_restore could not fill the new database${sentence(reasonOf(restored))} Nothing was copied.`,
    )
  }
}

function sentence(reason: string | null): string {
  return reason === null ? '.' : `: ${reason}.`
}

interface Running {
  output: Readable
  input: NodeJS.WritableStream
  /** Null when it ended well, else what it wrote and the signal that ended it. Never printed. */
  finished: Promise<string | null>
}

function run(program: readonly string[], databaseUrl: string, args: readonly string[]): Running {
  const [command, ...first] = program
  const env: Record<string, string> = libpqEnvironment(databaseUrl)
  for (const name of CHILD_ENV_ALLOWED) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  const child = spawn(command ?? '', [...first, ...args], {
    // Only what is listed above, so Node's type for the app's whole environment does not fit.
    env: env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let words = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    if (words.length < 20_000) words += chunk
  })
  const finished = new Promise<string | null>((resolve) => {
    child.once('error', () => {
      child.stdout.destroy()
      child.stdin.destroy()
      resolve('program not found')
    })
    child.once('close', (code, signal) =>
      resolve(code === 0 ? null : `${words}\n${signal ?? `exit ${code}`}`),
    )
  })
  return { output: child.stdout, input: child.stdin, finished }
}

/** The reasons worth naming, recognised in what the program wrote; its own words stay here. */
function reasonOf(words: string): string | null {
  if (words === 'program not found') return 'the program is not installed'
  if (/row-level security/i.test(words)) return 'its login may not see every row'
  if (/server version mismatch/i.test(words)) return 'the old database is newer than the program'
  if (/permission denied/i.test(words)) return 'its login may not read everything'
  if (/password authentication failed/i.test(words)) return 'the user name or password is wrong'
  if (/certificate/i.test(words)) return 'its certificate could not be verified'
  if (/timeout/i.test(words)) return 'a time limit was reached'
  if (/No space left/i.test(words)) return 'the disk is full'
  return null
}
