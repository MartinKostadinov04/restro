// The first step of every staging deploy (D216), run by the `database-update` service in
// docker-compose.staging.yml before the web app and the worker start: the one-time copy of the old
// database when DATABASE_COPY_FROM names it, then `db:migrate`, then `db:roles`, then a check that
// the passwords the web app and the worker were given open the database.
//
// Any failure ends it with a non-zero code, and then Compose does not start the web app or the
// worker. Its output is the deploy log: plain sentences, table names and counts, never a
// connection string, a password or a row. See docs/runbooks/staging-database-move.md.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { CopyRefused, copyDatabase } from './copy-database.ts'
import { failureCode, plainFailureWithCode, withClient } from './lib/connection.ts'
import { assertUsablePassword } from './lib/scram.ts'
import { assertSafeTarget, requireEnv } from './lib/target.ts'

const APPLICATION = 'restro-db-update'

const LOGINS = [
  { role: 'restro_app', password: 'DATABASE_APP_PASSWORD' },
  { role: 'restro_purge', password: 'DATABASE_PURGE_PASSWORD' },
  { role: 'restro_backup', password: 'DATABASE_BACKUP_PASSWORD' },
] as const

/** A failure said in words that are safe to print as they are. */
class UpdateStopped extends Error {
  override name = 'UpdateStopped'
}

const say = (line: string) => console.log(line)

/** The passwords are put into connection strings as they are, so only letters and digits work. */
function checkPasswords(): void {
  for (const { password: name } of LOGINS) {
    const password = requireEnv(name, 'Every database password must be set in Coolify.')
    if (!/^[A-Za-z0-9]+$/.test(password)) {
      throw new UpdateStopped(
        `${name} may hold only letters and digits. Make a new one with: openssl rand -hex 32`,
      )
    }
    try {
      assertUsablePassword(password)
    } catch (error) {
      throw new UpdateStopped(`${name}: ${(error as Error).message}`)
    }
  }
}

/** Opens the database as its owner; answers whether it holds nothing yet. */
async function ownerFindsNothing(owner: string): Promise<boolean> {
  try {
    return await withClient(owner, APPLICATION, async (client) => {
      const { rows } = await client.query<{ holds: boolean }>(
        `select exists (select 1 from pg_namespace
           where nspname !~ '^pg_' and nspname not in ('information_schema', 'public')) as holds`,
      )
      return rows[0]?.holds !== true
    })
  } catch (error) {
    if (failureCode(error) === '28P01') {
      throw new UpdateStopped(
        'DATABASE_OWNER_PASSWORD is not the password the database was made with. Put the old ' +
          'value back, or change the password as docs/runbooks/staging-coolify.md describes.',
      )
    }
    throw new UpdateStopped(`The database could not be opened: ${plainFailureWithCode(error)}.`)
  }
}

async function copyOrStartEmpty(owner: string, empty: boolean): Promise<void> {
  const from = process.env.DATABASE_COPY_FROM?.trim() ?? ''
  if (from !== '') {
    say('Step 1 of 3: copying the old database. The old one is only read.')
    const outcome = await copyDatabase({ from, to: owner })
    say(
      outcome === 'copied'
        ? 'THE COPY IS FINISHED AND EQUAL. Take DATABASE_COPY_FROM away in Coolify now.'
        : 'The old database was copied before, so nothing was copied this time. ' +
            'Take DATABASE_COPY_FROM away in Coolify now.',
    )
    return
  }
  if (!empty) {
    say('Step 1 of 3: nothing to copy.')
    return
  }
  // An empty database here is either the first deploy without the setting that brings the data, or
  // a lost volume. Neither may pass for a good deploy.
  if (process.env.DATABASE_START_EMPTY?.trim() !== '1') {
    throw new UpdateStopped(
      'The database is empty and DATABASE_COPY_FROM is not set. Set it to bring the old ' +
        'data across. Only to start with no data at all, set DATABASE_START_EMPTY to 1 instead.',
    )
  }
  say('Step 1 of 3: starting with an empty database, because DATABASE_START_EMPTY is 1.')
}

/** Runs one of the package's own commands, unchanged, with its own output. */
function runScript(file: string, failed: string): void {
  const script = fileURLToPath(new URL(file, import.meta.url))
  const { status } = spawnSync(process.execPath, [script], { stdio: 'inherit' })
  if (status !== 0) throw new UpdateStopped(failed)
}

async function checkLogins(owner: string): Promise<void> {
  for (const { role, password } of LOGINS) {
    const url = new URL(owner)
    url.username = role
    url.password = process.env[password] ?? ''
    try {
      await withClient(url.toString(), APPLICATION, (client) => client.query('select 1'))
    } catch (error) {
      throw new UpdateStopped(
        failureCode(error) === '28P01'
          ? `${password} is not the password ${role} has. Put the old value back, or, to change ` +
              `the password to this one, set ${password}_ROTATE to 1 for one deploy.`
          : `${role} could not open the database: ${plainFailureWithCode(error)}.`,
      )
    }
  }
}

async function main(): Promise<void> {
  const owner = requireEnv('DATABASE_URL_OWNER', 'It is the migration owner connection.')
  assertSafeTarget(owner, 'update-database')
  checkPasswords()
  await copyOrStartEmpty(owner, await ownerFindsNothing(owner))
  say('Step 2 of 3: the database updates.')
  runScript(
    './migrate.ts',
    'A database update failed, and all of this deploy’s updates were taken back.',
  )
  say('Step 3 of 3: who may read and write what.')
  runScript(
    './roles.ts',
    'The updates are in, but the rights could not be set. Deploying again carries on from here.',
  )
  await checkLogins(owner)
  say('THE DATABASE IS READY. The web app and the worker start now.')
}

main().catch((error: unknown) => {
  const words =
    error instanceof UpdateStopped || error instanceof CopyRefused
      ? error.message
      : error instanceof Error && error.message.startsWith('DATABASE_')
        ? error.message
        : `Something unexpected: ${plainFailureWithCode(error)}.`
  console.error(`THE DATABASE STEP FAILED: ${words}`)
  console.error('The web app and the worker do not start until a deploy gets past this step.')
  process.exitCode = 1
})
