// Set-up for tests that make two commands meet: the service path's time limits out of their way,
// and a place to hold a command still. It changes what this test process sends to Postgres, never
// the limits of the app, and holds nothing in the database, so no other test file waits for it.
import pg from 'pg'

type Query = (this: pg.Client, ...args: unknown[]) => unknown

const textOf = (query: unknown): string => {
  if (typeof query === 'string') return query
  const text = (query as { text?: unknown } | null)?.text
  return typeof text === 'string' ? text : ''
}

/** How the service path sets the limits of one command (`SERVICE_LOCK_TIMEOUT` and the next). */
const LIMIT = /^set local (lock_timeout|statement_timeout) = '[^']+'$/

/**
 * Runs `work` with every command's waiting limits at a minute instead of seconds. A command that
 * waits because the test makes it wait then can't answer `busy` only because the machine is slow;
 * a lock that is never released still ends. A deadlock is found by Postgres as always.
 * `before` sees each statement and may hold it back.
 */
export async function withoutTimeLimits<T>(
  work: () => Promise<T>,
  before: (text: string) => Promise<void> | null = () => null,
): Promise<T> {
  const client = pg.Client.prototype as unknown as { query: Query }
  const send = client.query
  client.query = function (query, ...rest) {
    const text = textOf(query)
    const limit = LIMIT.exec(text)
    if (limit !== null) return send.call(this, `set local ${limit[1]} = '60s'`)
    const held = before(text)
    if (held === null) return send.call(this, query, ...rest)
    return held.then(() => send.call(this, query, ...rest))
  }
  try {
    return await work()
  } finally {
    client.query = send
  }
}
