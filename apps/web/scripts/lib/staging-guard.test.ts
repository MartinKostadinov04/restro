import { describe, expect, it } from 'vitest'

import {
  assertStagingDatabaseIsPrivate,
  assertStagingDemoEnvironment,
  readStagingDemoPassword,
  redacted,
  stagingSecretsOf,
} from './staging-guard'

const SCRIPT = 'db:seed:demo:staging'
const appUrl = (over: { user?: string; host?: string; port?: string; tail?: string } = {}) =>
  `postgres://${over.user ?? 'restro_app'}:not-a-real-password@${over.host ?? 'restro-db'}${over.port ?? ':5432'}${over.tail ?? '/restro'}`

const staging = {
  RESTRO_DEMO_TARGET: 'staging',
  PAYMENTS_ENV: 'staging',
  BARSY_ENV: 'staging',
  NODE_ENV: 'production',
  DATABASE_URL: appUrl(),
}

describe('db:seed:demo:staging refusals', () => {
  it("runs as the app role on staging's own database, once a person has typed the word", () => {
    expect(() => assertStagingDemoEnvironment(staging, SCRIPT)).not.toThrow()
  })

  it.each([
    ['without the word', { RESTRO_DEMO_TARGET: undefined }, /RESTRO_DEMO_TARGET/],
    ['with another word', { RESTRO_DEMO_TARGET: 'production' }, /RESTRO_DEMO_TARGET/],
    ['from GitHub', { GITHUB_ACTIONS: 'true' }, /never from GitHub/],
    ['from any CI', { CI: 'true' }, /never from GitHub/],
    ['with production payments', { PAYMENTS_ENV: 'production' }, /PAYMENTS_ENV/],
    ['without a payments label', { PAYMENTS_ENV: undefined }, /PAYMENTS_ENV/],
    ['in a production deployment', { BARSY_ENV: 'production' }, /BARSY_ENV/],
    ['without a deployment label', { BARSY_ENV: undefined }, /BARSY_ENV/],
    ['under NODE_ENV development', { NODE_ENV: 'development' }, /NODE_ENV/],
    ['without a database', { DATABASE_URL: undefined }, /DATABASE_URL is not set/],
    ['with words for a database', { DATABASE_URL: 'not a url' }, /not a valid URL/],
    ['with another kind of database', { DATABASE_URL: 'mysql://restro-db/restro' }, /Postgres/],
  ])('refuses %s', (_name, over, message) => {
    expect(() => assertStagingDemoEnvironment({ ...staging, ...over }, SCRIPT)).toThrow(message)
  })

  it.each([
    ['a local database', appUrl({ host: 'localhost', port: ':54329' }), /own database/],
    ['127.0.0.1', appUrl({ host: '127.0.0.1' }), /own database/],
    ['the database by its address', appUrl({ host: '172.20.0.2' }), /own database/],
    ['another private host', appUrl({ host: 'postgres.internal' }), /own database/],
    ['a name that only starts alike', appUrl({ host: 'restro-db.example.com' }), /own database/],
    [
      'two hosts',
      'postgres://restro_app:x@restro-db,other.example.com:5432/restro',
      /DATABASE_URL/,
    ],
    [
      'the old hosted staging',
      appUrl({
        user: 'restro_app.abcdefghijklmnopqrst',
        host: 'aws-0-eu-central-1.pooler.supabase.com',
        tail: '/postgres?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt',
      }),
      /own database/,
    ],
    ['another port', appUrl({ port: ':6543' }), /port/],
    ['no port', appUrl({ port: '' }), /port/],
    ['another database', appUrl({ tail: '/postgres' }), /restro database/],
    ['a half-made copy', appUrl({ tail: '/restro_incoming' }), /restro database/],
    ['the owner role', appUrl({ user: 'restro_owner' }), /app role/],
    ['the superuser', appUrl({ user: 'postgres' }), /app role/],
    ['the purge role', appUrl({ user: 'restro_purge' }), /app role/],
    ['the backup role', appUrl({ user: 'restro_backup' }), /app role/],
    ['a second host', appUrl({ tail: '/restro?host=other.example.com' }), /after the database/],
    ['another role after it', appUrl({ tail: '/restro?user=postgres' }), /after the database/],
  ])('refuses %s', (_name, url, message) => {
    expect(() => assertStagingDemoEnvironment({ ...staging, DATABASE_URL: url }, SCRIPT)).toThrow(
      message,
    )
  })

  it('names settings in its refusals, never their values', () => {
    const env = { ...staging, DATABASE_URL: appUrl({ user: 'some_owner' }) }
    expect(() => assertStagingDemoEnvironment(env, SCRIPT)).toThrow(
      expect.objectContaining({
        message: expect.not.stringMatching(/not-a-real-password|some_owner/),
      }),
    )
  })
})

describe("where staging's database name leads", () => {
  const at =
    (...addresses: string[]) =>
    () =>
      Promise.resolve(
        addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
      )

  it.each(['10.0.3.4', '172.18.0.5', '192.168.1.2', 'fd00::5'])('accepts %s', async (address) => {
    await expect(assertStagingDatabaseIsPrivate(SCRIPT, at(address))).resolves.toBeUndefined()
  })

  it.each([
    ['a public address', ['203.0.113.7']],
    ['this machine', ['127.0.0.1']],
    ['a public address behind a private one', ['10.0.3.4', '203.0.113.7']],
    ['a public IPv6 address', ['2001:db8::1']],
    ['an address just outside the private range', ['172.32.0.1']],
  ])('refuses %s', async (_name, addresses) => {
    await expect(assertStagingDatabaseIsPrivate(SCRIPT, at(...addresses))).rejects.toThrow(
      /outside this deployment/,
    )
  })

  it('refuses where the name leads nowhere', async () => {
    await expect(assertStagingDatabaseIsPrivate(SCRIPT, at())).rejects.toThrow(/no restro-db here/)
    await expect(
      assertStagingDatabaseIsPrivate(SCRIPT, () => Promise.reject(new Error('ENOTFOUND'))),
    ).rejects.toThrow(/no restro-db here/)
  })
})

describe('the staging demo password', () => {
  it('takes STAGING_DEMO_PASSWORD as it is', () => {
    expect(readStagingDemoPassword({ STAGING_DEMO_PASSWORD: ' eight-ch ' }, SCRIPT)).toBe(
      ' eight-ch ',
    )
  })

  it.each([
    [{}, /not set/],
    [{ STAGING_DEMO_PASSWORD: '' }, /not set/],
    [{ STAGING_DEMO_PASSWORD: 'seven77' }, /at least 8/],
    [{ STAGING_DEMO_PASSWORD: 'x'.repeat(129) }, /longer than 128/],
    [{ STAGING_DEMO_PASSWORD: 'long-enough', DEV_ADMIN_PASSWORD: 'long-enough' }, /DEV_ADMIN/],
    [{ STAGING_DEMO_PASSWORD: 'long-enough', DEV_ADMIN_EMAIL: 'a@b.test' }, /DEV_ADMIN/],
  ])('refuses %j', (env, message) => {
    expect(() => readStagingDemoPassword(env, SCRIPT)).toThrow(message)
  })

  it('never puts the password in its message', () => {
    expect(() => readStagingDemoPassword({ STAGING_DEMO_PASSWORD: 'shortpw' }, SCRIPT)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('shortpw') }),
    )
  })
})

describe('a failure message for the log', () => {
  it('cuts out the connection string, its parts and the secrets', () => {
    const env = {
      ...staging,
      STAGING_DEMO_PASSWORD: 'demo-password-for-tests',
      STAFF_PIN_PEPPER: 'pepper-for-tests-only',
    }
    const message = `connect failed for ${env.DATABASE_URL}; user restro_app at restro-db; password not-a-real-password; demo-password-for-tests; pepper-for-tests-only`
    const out = redacted(message, stagingSecretsOf(env))
    for (const value of [
      'not-a-real-password',
      'restro_app',
      'restro-db',
      'demo-password-for-tests',
      'pepper-for-tests-only',
    ]) {
      expect(out).not.toContain(value)
    }
    expect(out).toContain('connect failed for')
  })

  it('leaves short values alone', () => {
    expect(redacted('a refusal: spot_taken', ['a', 'ab', 'abc'])).toBe('a refusal: spot_taken')
  })
})
