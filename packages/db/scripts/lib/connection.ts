// Connections of the owner-only scripts to databases that are not the one in DATABASE_URL_OWNER,
// and what may be said when one fails. Nothing here ever puts a connection string, a password, a
// host or a row's content into a message: the scripts' output is a deploy log.
import pg from 'pg'

/** The settings a child `pg_dump` or `pg_restore` gets instead of a connection string. */
export function libpqEnvironment(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl)
  const environment: Record<string, string> = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: databaseNameOf(databaseUrl),
  }
  if (url.port !== '') environment.PGPORT = url.port
  const sslmode = url.searchParams.get('sslmode')
  if (sslmode !== null) environment.PGSSLMODE = sslmode
  const certificate = url.searchParams.get('sslrootcert')
  if (certificate !== null) environment.PGSSLROOTCERT = certificate
  return environment
}

export function databaseNameOf(databaseUrl: string): string {
  return decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''))
}

/** The same server and login, another database. */
export function onDatabase(databaseUrl: string, name: string): string {
  const url = new URL(databaseUrl)
  url.pathname = `/${encodeURIComponent(name)}`
  return url.toString()
}

/** Runs `work` with a connection of its own, closed afterwards whatever happens. */
export async function withClient<T>(
  databaseUrl: string,
  applicationName: string,
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: applicationName,
    connectionTimeoutMillis: 15_000,
  })
  // A connection that breaks between two queries raises an event; the next query reports it.
  client.on('error', () => undefined)
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

/** The code of a failure (SQLSTATE or Node's), found through whatever wraps it. */
export function failureCode(error: unknown): string | null {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 5; depth += 1) {
    const { code } = at as { code?: unknown }
    if (typeof code === 'string') return code
    if (at instanceof AggregateError && at.errors.length > 0) {
      at = at.errors[0]
      continue
    }
    at = at.cause
  }
  return null
}

const CERTIFICATE_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/**
 * What went wrong, in words that are safe in a log: chosen from the failure's code, never quoted
 * from its message, because Postgres puts values of rows into some messages.
 */
export function plainFailure(error: unknown): string {
  const code = failureCode(error)
  if (code === null) return 'it failed without a code'
  if (code === '28P01' || code === '28000') return 'the user name or the password is wrong'
  if (code === '3D000') return 'there is no database of that name'
  if (code === '42501') return 'its login may not read everything (missing rights)'
  if (code === '53300') return 'the database has no free connection'
  if (code === '57014') return 'a statement ran into a time limit'
  if (code === '55P03') return 'something else holds a lock'
  if (code === 'ENOENT') return 'a file or program it needs is not there'
  if (CERTIFICATE_CODES.has(code)) return 'its certificate could not be verified'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'its address was not found'
  if (code === 'ECONNREFUSED') return 'nothing answers at its address'
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EHOSTUNREACH') {
    return 'the connection was lost or never opened'
  }
  return 'it failed'
}

/** `plainFailure` with the code behind it, for whoever is asked to look at the log. */
export function plainFailureWithCode(error: unknown): string {
  const code = failureCode(error)
  return code === null ? plainFailure(error) : `${plainFailure(error)} (code ${code})`
}

/**
 * Where in the database a failure happened: its code, table, column and constraint, all names from
 * our own migrations. Postgres's message and detail stay out, because they may quote a row.
 */
export function failurePlace(error: unknown): string {
  const place: string[] = []
  const code = failureCode(error)
  if (code !== null) place.push(`code ${code}`)
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 5; depth += 1) {
    const { table, column, constraint } = at as Partial<
      Record<'table' | 'column' | 'constraint', unknown>
    >
    if (typeof table === 'string') place.push(`table ${table}`)
    if (typeof column === 'string') place.push(`column ${column}`)
    if (typeof constraint === 'string') place.push(`constraint ${constraint}`)
    at = at.cause
  }
  return place.join(', ')
}
