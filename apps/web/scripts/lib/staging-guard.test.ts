import { describe, expect, it } from 'vitest'

import {
  assertStagingDemoEnvironment,
  readStagingDemoPassword,
  redacted,
  stagingSecretsOf,
  stagingTargetOf,
} from './staging-guard'

const SCRIPT = 'db:seed:demo:staging'
const REF = 'abcdefghijklmnopqrst'
const HOST = 'aws-0-eu-central-1.pooler.supabase.com'
const TAIL = '/postgres?sslmode=verify-full&sslrootcert=/home/runner/work/_temp/supabase-ca.crt'
const appUrl = (over: { user?: string; host?: string; port?: string; tail?: string } = {}) =>
  `postgresql://${over.user ?? `restro_app.${REF}`}:not-a-real-password@${over.host ?? HOST}:${over.port ?? '5432'}${over.tail ?? TAIL}`

const staging = {
  RESTRO_DEMO_TARGET: 'staging',
  GITHUB_ACTIONS: 'true',
  GITHUB_REF_NAME: 'staging',
  STAGING_DB_POOLER_HOST: HOST,
  STAGING_DB_PROJECT_REF: REF,
  DATABASE_URL: appUrl(),
}

describe('the staging target, from the owner connection string', () => {
  it('hands on the pooler host and the project ref', () => {
    expect(stagingTargetOf(`postgresql://postgres.${REF}:x@${HOST}:5432${TAIL}`, SCRIPT)).toEqual({
      poolerHost: HOST,
      projectRef: REF,
    })
  })

  it.each([
    [undefined, /not set/],
    ['not a url', /not a valid URL/],
    [`mysql://postgres.${REF}:x@${HOST}:5432/postgres`, /not a Postgres/],
    [`postgresql://postgres.${REF}:x@db.${REF}.supabase.co:5432/postgres`, /session pooler/],
    [`postgresql://postgres.${REF}:x@localhost:5432/postgres`, /session pooler/],
    [`postgresql://postgres:x@${HOST}:5432/postgres`, /postgres\.<project ref>/],
    [`postgresql://restro_app.${REF}:x@${HOST}:5432/postgres`, /postgres\.<project ref>/],
    [`postgresql://postgres.${REF}:x@${HOST}:5432/postgres?host=localhost`, /second host/],
  ])('refuses %j', (url, message) => {
    expect(() => stagingTargetOf(url, SCRIPT)).toThrow(message)
  })

  it('never puts the connection string in its message', () => {
    const url = `postgresql://postgres:secret-value@${HOST}:5432/postgres`
    expect(() => stagingTargetOf(url, SCRIPT)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret-value') }),
    )
  })
})

describe('db:seed:demo:staging refusals', () => {
  it('runs as the app role on the staging pooler, under the workflow', () => {
    expect(assertStagingDemoEnvironment(staging, SCRIPT)).toEqual({
      poolerHost: HOST,
      projectRef: REF,
    })
    expect(() =>
      assertStagingDemoEnvironment(
        { ...staging, DATABASE_URL: appUrl().replace('postgresql:', 'postgres:') },
        SCRIPT,
      ),
    ).not.toThrow()
  })

  it.each([
    ['without the flag', { RESTRO_DEMO_TARGET: undefined }, /RESTRO_DEMO_TARGET/],
    ['with another flag value', { RESTRO_DEMO_TARGET: 'production' }, /RESTRO_DEMO_TARGET/],
    ['outside GitHub Actions', { GITHUB_ACTIONS: undefined }, /workflow/],
    ['from another branch', { GITHUB_REF_NAME: 'main' }, /staging branch/],
    ['with production payments', { PAYMENTS_ENV: 'production' }, /PAYMENTS_ENV/],
    ['under NODE_ENV development', { NODE_ENV: 'development' }, /NODE_ENV/],
    ['without the expected host', { STAGING_DB_POOLER_HOST: undefined }, /POOLER_HOST/],
    ['with localhost as the expected host', { STAGING_DB_POOLER_HOST: 'localhost' }, /POOLER_HOST/],
    ['without the expected ref', { STAGING_DB_PROJECT_REF: '' }, /PROJECT_REF/],
    ['without a database', { DATABASE_URL: undefined }, /DATABASE_URL is not set/],
  ])('refuses %s', (_name, over, message) => {
    expect(() => assertStagingDemoEnvironment({ ...staging, ...over }, SCRIPT)).toThrow(message)
  })

  it.each([
    ['a local database', appUrl({ host: 'localhost', port: '54329' }), /this machine/],
    ['127.0.0.1', appUrl({ host: '127.0.0.1' }), /this machine/],
    ['a private host', appUrl({ host: 'postgres.railway.internal' }), /this machine/],
    ['the direct host', appUrl({ host: `db.${REF}.supabase.co` }), /not the staging pooler/],
    [
      'another pooler (production lives in another project or region)',
      appUrl({ host: 'aws-1-eu-central-1.pooler.supabase.com' }),
      /not the staging pooler/,
    ],
    ['the transaction pooler', appUrl({ port: '6543' }), /port/],
    [
      'another database',
      appUrl({ tail: TAIL.replace('/postgres', '/restro') }),
      /postgres database/,
    ],
    ['the owner role', appUrl({ user: `postgres.${REF}` }), /app role/],
    ['the purge role', appUrl({ user: `restro_purge.${REF}` }), /app role/],
    [
      'the app role of another project',
      appUrl({ user: 'restro_app.zzzzzzzzzzzzzzzzzzzz' }),
      /app role/,
    ],
    ['the app role without a ref', appUrl({ user: 'restro_app' }), /app role/],
    ['no certificate check', appUrl({ tail: '/postgres?sslmode=require' }), /certificate/],
    ['a second host', appUrl({ tail: `${TAIL}&host=localhost` }), /second host/],
  ])('refuses %s', (_name, url, message) => {
    expect(() => assertStagingDemoEnvironment({ ...staging, DATABASE_URL: url }, SCRIPT)).toThrow(
      message,
    )
  })

  it('names settings in its refusals, never their values', () => {
    const env = { ...staging, DATABASE_URL: appUrl({ user: `postgres.${REF}` }) }
    expect(() => assertStagingDemoEnvironment(env, SCRIPT)).toThrow(
      expect.objectContaining({
        message: expect.not.stringMatching(/not-a-real-password|abcdefgh/),
      }),
    )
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

describe('a failure message for the public log', () => {
  it('cuts out the connection string, its parts and the secrets', () => {
    const env = {
      ...staging,
      STAGING_DEMO_PASSWORD: 'demo-password-for-tests',
      STAFF_PIN_PEPPER: 'pepper-for-tests-only',
    }
    const message = `connect failed for ${env.DATABASE_URL}; user restro_app.${REF} at ${HOST}; password not-a-real-password; demo-password-for-tests; pepper-for-tests-only`
    const out = redacted(message, stagingSecretsOf(env))
    for (const value of [
      'not-a-real-password',
      REF,
      HOST,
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
