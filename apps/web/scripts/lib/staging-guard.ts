// Refusals of the staging demo seed (`pnpm db:seed:demo:staging`, #700). The local demo seed's own
// guard (`guard.ts`'s `assertDevEnvironment`) refuses every database that is not on this machine
// and stays exactly as it is (D67: guardrails only tighten). This is a second, narrower door beside
// it, opened for one case on Martin's word (11-30): the demo club on the staging database, from the
// hand-started "Staging demo club" workflow and nowhere else.
//
// It lets through one database only: the Supabase session pooler host and project ref that the
// workflow reads from its own `STAGING_DATABASE_URL_OWNER` secret (`stagingTargetOf`, which hands
// on the host and the ref and never the owner's credentials), reached as the app role
// `restro_app.<ref>`. Every other host — production, a local database, another project — is
// refused, and so is a run without the workflow's explicit flag.
//
// Pure: no I/O. Messages name settings, never their values: the repository is public, and so are
// the workflow's logs.

/** The flag the workflow sets, and the only value it may have. */
export const STAGING_DEMO_FLAG = 'RESTRO_DEMO_TARGET'
export const STAGING_DEMO_FLAG_VALUE = 'staging'

/** The settings the workflow's target step writes (`stagingTargetOf`). */
export const STAGING_POOLER_HOST_SETTING = 'STAGING_DB_POOLER_HOST'
export const STAGING_PROJECT_REF_SETTING = 'STAGING_DB_PROJECT_REF'

/** The one setting the demo accounts' password comes from (a `staging` environment secret). */
export const STAGING_DEMO_PASSWORD_SETTING = 'STAGING_DEMO_PASSWORD'

/** The shortest password the app takes (`createAuth`'s `minPasswordLength`) and the longest. */
const PASSWORD_MIN = 8
const PASSWORD_MAX = 128

/** Supabase's shared session pooler: `aws-<n>-<region>.pooler.supabase.com` (supabase-setup §4). */
const POOLER_HOST = /^aws-\d+-[a-z]+-[a-z]+-\d+\.pooler\.supabase\.com$/
/** A Supabase project ref: lower-case letters and digits. */
const PROJECT_REF = /^[a-z0-9]{10,40}$/
/** The session pooler's port; the transaction pooler (6543) is not what staging uses. */
const SESSION_PORT = '5432'
/** The database name on Supabase; our schemas live inside it. */
const DATABASE_PATH = '/postgres'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])

/** The staging database the seed may write: the pooler's host and the project ref. */
export interface StagingTarget {
  readonly poolerHost: string
  readonly projectRef: string
}

function isLocal(host: string): boolean {
  return (
    LOCAL_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  )
}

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
  // `?host=` would send the connection somewhere other than the host the URL names.
  if (value.searchParams.has('host') || value.searchParams.has('hostaddr')) {
    throw new Error(`${script} refuses to run: ${name} names a second host.`)
  }
  return value
}

/**
 * The staging target, read from the owner's connection string (`STAGING_DATABASE_URL_OWNER`): the
 * pooler host it names and the project ref its user `postgres.<ref>` carries. The workflow runs
 * this in a step of its own, so the seed's process never holds the owner's credentials.
 */
export function stagingTargetOf(ownerUrl: string | undefined, script: string): StagingTarget {
  const url = parsed(ownerUrl, 'STAGING_DATABASE_URL_OWNER', script)
  const host = url.hostname.toLowerCase()
  if (!POOLER_HOST.test(host)) {
    throw new Error(
      `${script} refuses to run: STAGING_DATABASE_URL_OWNER does not name the Supabase session pooler.`,
    )
  }
  const user = decodeURIComponent(url.username)
  const match = /^postgres\.([a-z0-9]+)$/.exec(user)
  const ref = match?.[1]
  if (ref === undefined || !PROJECT_REF.test(ref)) {
    throw new Error(
      `${script} refuses to run: the user of STAGING_DATABASE_URL_OWNER is not postgres.<project ref>.`,
    )
  }
  return { poolerHost: host, projectRef: ref }
}

/**
 * Throws unless this is the staging demo workflow writing the staging database as the app role:
 * the workflow's flag, a GitHub Actions run of the `staging` branch, payments not in production,
 * and a `DATABASE_URL` that is the session pooler of the staging project (host and ref from
 * `STAGING_DB_POOLER_HOST` and `STAGING_DB_PROJECT_REF`), as `restro_app.<ref>`, on the `postgres`
 * database, with the certificate checked. Returns the target it allowed.
 */
export function assertStagingDemoEnvironment(
  env: Record<string, string | undefined>,
  script: string,
): StagingTarget {
  if (env[STAGING_DEMO_FLAG] !== STAGING_DEMO_FLAG_VALUE) {
    throw new Error(
      `${script} refuses to run: ${STAGING_DEMO_FLAG} must be "${STAGING_DEMO_FLAG_VALUE}" (the "Staging demo club" workflow sets it).`,
    )
  }
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REF_NAME !== 'staging') {
    throw new Error(
      `${script} refuses to run: only the "Staging demo club" workflow, started from the staging branch, runs it.`,
    )
  }
  if ((env.PAYMENTS_ENV ?? '').trim().toLowerCase() === 'production') {
    throw new Error(`${script} refuses to run: PAYMENTS_ENV is production.`)
  }
  if (env.NODE_ENV === 'development') {
    throw new Error(`${script} refuses to run: NODE_ENV is development (that is db:seed:demo).`)
  }

  const expectedHost = env[STAGING_POOLER_HOST_SETTING]?.trim().toLowerCase() ?? ''
  const expectedRef = env[STAGING_PROJECT_REF_SETTING]?.trim() ?? ''
  if (!POOLER_HOST.test(expectedHost) || isLocal(expectedHost)) {
    throw new Error(
      `${script} refuses to run: ${STAGING_POOLER_HOST_SETTING} is not a Supabase session pooler host.`,
    )
  }
  if (!PROJECT_REF.test(expectedRef)) {
    throw new Error(
      `${script} refuses to run: ${STAGING_PROJECT_REF_SETTING} is not a project ref.`,
    )
  }

  const url = parsed(env.DATABASE_URL, 'DATABASE_URL', script)
  const host = url.hostname.toLowerCase()
  if (isLocal(host)) {
    throw new Error(
      `${script} refuses to run: DATABASE_URL is a database on this machine or a private network.`,
    )
  }
  if (host !== expectedHost) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the staging pooler.`)
  }
  if (url.port !== SESSION_PORT) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the session pooler's port.`)
  }
  if (url.pathname !== DATABASE_PATH) {
    throw new Error(`${script} refuses to run: DATABASE_URL is not the postgres database.`)
  }
  if (decodeURIComponent(url.username) !== `restro_app.${expectedRef}`) {
    throw new Error(
      `${script} refuses to run: DATABASE_URL is not the app role of the staging project.`,
    )
  }
  if (url.searchParams.get('sslmode') !== 'verify-full' || !url.searchParams.get('sslrootcert')) {
    throw new Error(
      `${script} refuses to run: DATABASE_URL does not check the server's certificate (sslmode=verify-full and sslrootcert).`,
    )
  }
  return { poolerHost: expectedHost, projectRef: expectedRef }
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
 * A failure's message with every given value cut out, for the public log: a driver's message can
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
    env[STAGING_POOLER_HOST_SETTING],
    env[STAGING_PROJECT_REF_SETTING],
  ]
  try {
    const url = new URL(env.DATABASE_URL ?? '')
    values.push(url.password, decodeURIComponent(url.password), url.username, url.hostname)
  } catch {
    // Not a URL: the whole value is already in the list.
  }
  return values.filter((value): value is string => value !== undefined && value !== '')
}
