// Refusals of the staging demo seed (`restro-demo-club` in staging's web container, #700, D216). The
// local demo seed's own guard (`guard.ts`'s `assertDevEnvironment`) refuses every database that is
// not on this machine and stays exactly as it is (D67: guardrails only tighten). This is a second,
// narrower door beside it, opened for one case on Martin's word (11-30): the demo club on staging's
// own database, started on purpose by a person on staging's server and nowhere else.
//
// It lets through one database only: the `restro-db` service of staging's deployment
// (docker-compose.staging.yml), as the app role `restro_app`, and only while that name leads to a
// private address. Every other host (production, a local database, a hosted one) is refused, and so
// are a run on GitHub, a run in a deployment that does not say it is staging, and a run without the
// word the person types.
//
// Messages name settings, never their values.
import { lookup } from 'node:dns/promises'
import { BlockList } from 'node:net'

/** The word the person types at `restro-demo-club` arrives here, and its only accepted value. */
export const STAGING_DEMO_FLAG = 'RESTRO_DEMO_TARGET'
export const STAGING_DEMO_FLAG_VALUE = 'staging'

/** The one setting the demo accounts' password comes from (typed at `restro-demo-club`). */
export const STAGING_DEMO_PASSWORD_SETTING = 'STAGING_DEMO_PASSWORD'

/** The shortest password the app takes (`createAuth`'s `minPasswordLength`) and the longest. */
const PASSWORD_MIN = 8
const PASSWORD_MAX = 128

/** Staging's own database, as docker-compose.staging.yml names it. */
const DATABASE_HOST = 'restro-db'
const DATABASE_PORT = '5432'
const DATABASE_PATH = '/restro'
const DATABASE_ROLE = 'restro_app'

/** The addresses a private network has (RFC 1918, RFC 4193); this machine's own are not in it. */
const PRIVATE = new BlockList()
PRIVATE.addSubnet('10.0.0.0', 8)
PRIVATE.addSubnet('172.16.0.0', 12)
PRIVATE.addSubnet('192.168.0.0', 16)
PRIVATE.addSubnet('fc00::', 7, 'ipv6')

function parsed(url: string | undefined, name: string, script: string): URL {
  if (url === undefined || url.trim() === '') {
    throw new Error(`${script} refuses to run: ${name} is not set.`)
  }
  let value: URL
  try {
    value = new URL(url)
  } catch {
    throw new Error(`${script} refuses to run: ${name} is not a valid URL.`)
  }
  if (value.protocol !== 'postgres:' && value.protocol !== 'postgresql:') {
    throw new Error(`${script} refuses to run: ${name} is not a Postgres connection string.`)
  }
  return value
}

/**
 * Throws unless this is a person filling staging's own database as the app role: the word they
 * typed, a deployment whose two labels both say staging, not GitHub, and a `DATABASE_URL` that is
 * exactly `restro_app` on `restro-db:5432/restro` with nothing after it.
 */
export function assertStagingDemoEnvironment(
  env: Record<string, string | undefined>,
  script: string,
): void {
  if (env[STAGING_DEMO_FLAG] !== STAGING_DEMO_FLAG_VALUE) {
    throw new Error(
      `${script} refuses to run: ${STAGING_DEMO_FLAG} must be "${STAGING_DEMO_FLAG_VALUE}" (restro-demo-club asks for the word).`,
    )
  }
  if (env.GITHUB_ACTIONS !== undefined || env.CI !== undefined) {
    throw new Error(
      `${script} refuses to run: it is started on staging's server, never from GitHub.`,
    )
  }
  for (const name of ['PAYMENTS_ENV', 'BARSY_ENV']) {
    if (env[name] !== 'staging') {
      throw new Error(`${script} refuses to run: ${name} is not staging.`)
    }
  }
  if (env.NODE_ENV === 'development') {
    throw new Error(`${script} refuses to run: NODE_ENV is development (that is db:seed:demo).`)
  }

  const url = parsed(env.DATABASE_URL, 'DATABASE_URL', script)
  if (url.hostname !== DATABASE_HOST) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not staging's own database.`)
  }
  if (url.port !== DATABASE_PORT) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the database's port.`)
  }
  if (url.pathname !== DATABASE_PATH) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the restro database.`)
  }
  if (url.username !== DATABASE_ROLE) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the app role.`)
  }
  // Anything after the name could send the connection elsewhere (`?host=`) or change its role.
  if (url.search !== '' || url.hash !== '') {
    throw new Error(`${script} refuses to run: DATABASE_URL has something after the database.`)
  }
}

/** Every address a name leads to. */
type Lookup = (host: string) => Promise<readonly { address: string; family: number }[]>

/**
 * Throws unless `restro-db` leads to private addresses only, so a name that somebody pointed at a
 * server outside this deployment's network is refused before anything connects.
 */
export async function assertStagingDatabaseIsPrivate(
  script: string,
  find: Lookup = (host) => lookup(host, { all: true }),
): Promise<void> {
  const addresses = await find(DATABASE_HOST).catch(() => [])
  if (addresses.length === 0) {
    throw new Error(
      `${script} refuses to run: there is no ${DATABASE_HOST} here; it runs in staging's web container.`,
    )
  }
  if (!addresses.every((at) => PRIVATE.check(at.address, at.family === 6 ? 'ipv6' : 'ipv4'))) {
    throw new Error(
      `${script} refuses to run: ${DATABASE_HOST} leads outside this deployment's private network.`,
    )
  }
}

/**
 * The demo accounts' password on staging: `STAGING_DEMO_PASSWORD`, one for every account, never
 * the local `DEV_ADMIN_*` pair (a run that has either of those set is refused, so the two can never
 * be mixed up). Taken as it is, not trimmed: it is a password.
 */
export function readStagingDemoPassword(
  env: Record<string, string | undefined>,
  script: string,
): string {
  if (env.DEV_ADMIN_EMAIL !== undefined || env.DEV_ADMIN_PASSWORD !== undefined) {
    throw new Error(
      `${script} refuses to run: DEV_ADMIN_EMAIL or DEV_ADMIN_PASSWORD is set; staging uses ${STAGING_DEMO_PASSWORD_SETTING} only.`,
    )
  }
  const password = env[STAGING_DEMO_PASSWORD_SETTING]
  if (password === undefined || password === '') {
    throw new Error(`${script} refuses to run: ${STAGING_DEMO_PASSWORD_SETTING} is not set.`)
  }
  if (password.length < PASSWORD_MIN) {
    throw new Error(
      `${script} refuses to run: ${STAGING_DEMO_PASSWORD_SETTING} needs at least ${PASSWORD_MIN} characters.`,
    )
  }
  if (password.length > PASSWORD_MAX) {
    throw new Error(
      `${script} refuses to run: ${STAGING_DEMO_PASSWORD_SETTING} is longer than ${PASSWORD_MAX} characters.`,
    )
  }
  return password
}

/**
 * A failure's message with every given value cut out, for the log: a driver's message can
 * quote a host, a user name or a connection string. Values shorter than four characters are left
 * alone (cutting "a" out of every word would hide the message, not a secret).
 */
export function redacted(message: string, values: readonly (string | undefined)[]): string {
  const cut = [...new Set(values.filter((value): value is string => (value?.length ?? 0) >= 4))]
    // Longest first, so a connection string goes before the password inside it.
    .sort((a, b) => b.length - a.length)
  let out = message
  for (const value of cut) out = out.split(value).join('[hidden]')
  return out
}

/** The values a staging run's failure message must never show: the secrets and the URL's parts. */
export function stagingSecretsOf(env: Record<string, string | undefined>): string[] {
  const values: (string | undefined)[] = [
    env.DATABASE_URL,
    env[STAGING_DEMO_PASSWORD_SETTING],
    env.BETTER_AUTH_SECRET,
    env.STAFF_PIN_PEPPER,
  ]
  try {
    const url = new URL(env.DATABASE_URL ?? '')
    values.push(url.password, decodeURIComponent(url.password), url.username, url.hostname)
  } catch {
    // Not a URL: the whole value is already in the list.
  }
  return values.filter((value): value is string => value !== undefined && value !== '')
}
