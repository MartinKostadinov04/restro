// The first step of a staging deploy (D216, ../scripts/update-database.ts), run as the program the
// container runs, against scratch databases: what it does, what it refuses, and that its output
// never holds a password or a connection string. With the containers around it: CI's
// "staging-database" job.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { onDatabase, withClient } from '../scripts/lib/connection.ts'

import { hasDatabase, ownerDatabaseUrl } from './database'

const SCRIPT = fileURLToPath(new URL('../scripts/update-database.ts', import.meta.url))

describe.skipIf(!hasDatabase)('the database step of a deploy', () => {
  const name = `restro_up1351_${randomUUID().replaceAll('-', '').slice(0, 10)}`
  let admin: pg.Client

  const url = () => onDatabase(ownerDatabaseUrl(), name)
  /** Runs the step. The passwords are ones no role has: nothing here ever rotates one. */
  function update(settings: Record<string, string> = {}): { status: number | null; log: string } {
    const env: Record<string, string> = {
      DATABASE_URL_OWNER: url(),
      DATABASE_APP_PASSWORD: 'wrongAppPassword0123',
      DATABASE_PURGE_PASSWORD: 'wrongPurgePassword0123',
      DATABASE_BACKUP_PASSWORD: 'wrongBackupPassword0123',
      ...settings,
    }
    for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP']) {
      const value = process.env[key]
      if (value !== undefined) env[key] = value
    }
    const run = spawnSync(process.execPath, [SCRIPT], {
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    })
    const log = `${run.stdout}${run.stderr}`
    for (const [key, value] of Object.entries(env)) {
      if (/PASSWORD$|COPY_FROM$|^DATABASE_URL/.test(key) && value !== '') {
        expect(log, `the log holds ${key}`).not.toContain(value)
      }
    }
    expect(log).not.toContain('postgres://')
    return { status: run.status, log }
  }
  const holds = () =>
    withClient(url(), 'restro-db-test', async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `select nspname || '.' || coalesce(relname, '') as name
           from pg_namespace n left join pg_class c on c.relnamespace = n.oid
          where nspname !~ '^pg_' and nspname not in ('information_schema', 'public') order by 1`,
      )
      return rows.map((row) => row.name)
    })

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: onDatabase(ownerDatabaseUrl(), 'postgres') })
    await admin.connect()
  })
  beforeEach(() => admin.query(`create database ${name}`))
  // Dropping a database waits for the disk, which is slow on a busy machine.
  afterEach(() => admin.query(`drop database if exists ${name} with (force)`), 60_000)
  afterAll(() => admin.end())

  it('stops at an empty database nobody said may start empty', async () => {
    const { status, log } = update()
    expect(status).toBe(1)
    expect(log).toMatch(/THE DATABASE STEP FAILED: The database is empty/)
    expect(log).toMatch(/The web app and the worker do not start/)
    expect(await holds()).toEqual([])
  }, 30_000)

  it('updates the database and then stops at a password its role does not have', async () => {
    const { status, log } = update({ DATABASE_START_EMPTY: '1' })
    expect(log).toMatch(/up to date \(\d+ migrations applied\)/)
    expect(log).toMatch(/DATABASE_APP_PASSWORD is not the password restro_app has/)
    expect(log).toMatch(/DATABASE_APP_PASSWORD_ROTATE to 1/)
    expect(log).not.toMatch(/READY/)
    expect(status).toBe(1)
    expect(await holds()).toContain('restro.tenants')
    // Run again, it has nothing left to do and needs no setting to go on.
    expect(update().log).toMatch(/nothing to copy/)
  }, 120_000)

  it('leaves the database as it was when an update fails', async () => {
    await withClient(url(), 'restro-db-test', (client) => client.query('create schema restro'))
    const { status, log } = update()
    expect(status).toBe(1)
    expect(log).toMatch(/db:migrate failed at: code 42P06/)
    expect(log).toMatch(/all of this deploy’s updates were taken back/)
    expect((await holds()).filter((held) => held.startsWith('restro.'))).toEqual(['restro.'])
  }, 60_000)

  it('refuses a copy into a database that holds something', async () => {
    await withClient(url(), 'restro-db-test', (client) => client.query('create schema restro'))
    const { status, log } = update({ DATABASE_COPY_FROM: ownerDatabaseUrl() })
    expect(status).toBe(1)
    expect(log).toMatch(/THE DATABASE STEP FAILED: The new database is not empty/)
    expect(await holds()).toEqual(['restro.'])
  }, 30_000)

  it.each([
    [{ DATABASE_APP_PASSWORD: '' }, /DATABASE_APP_PASSWORD is not set/],
    [{ DATABASE_PURGE_PASSWORD: 'has/a@slash0123456' }, /only letters and digits/],
    [{ DATABASE_BACKUP_PASSWORD: 'tooShort1' }, /at least 16 characters/],
  ])('refuses a password that cannot work before it touches anything', async (settings, words) => {
    const { status, log } = update({ ...settings, DATABASE_START_EMPTY: '1' })
    expect(status).toBe(1)
    expect(log).toMatch(words)
    expect(await holds()).toEqual([])
  })

  it('refuses a database that is not on this machine unless the deploy allows it', () => {
    const { status, log } = update({
      DATABASE_URL_OWNER: 'postgres://restro_owner:x@db.example.com:5432/restro',
    })
    expect(status).toBe(1)
    expect(log).toMatch(/THE DATABASE STEP FAILED/)
    expect(log).not.toMatch(/Step 1/)
  })
})
