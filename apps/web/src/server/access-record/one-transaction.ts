// Runs one call of the real server code and takes back everything it wrote, so that every person
// is asked the same question of the same world and nothing has to be seeded again.
//
// The app keeps two pools (the tenant one and Better Auth's). While a call runs, both are handed
// one and the same connection, inside a transaction that is rolled back at the end: the code's own
// `begin` becomes a savepoint, its `commit` a release, its `rollback` a rollback to the savepoint.
// The queries, the role (`restro_app`), row-level security and the read-only mode are the real ones.
import pg from 'pg'

type Query = (...args: unknown[]) => Promise<unknown>
interface PoolPrototype {
  connect: (...args: unknown[]) => unknown
  query: (...args: unknown[]) => unknown
}

const prototype = pg.Pool.prototype as unknown as PoolPrototype
const real = { connect: prototype.connect, query: prototype.query }

/** Pools that keep their own connections: the owner's, which looks at the world from outside. */
const outside = new WeakSet<object>()

/** Longest wait for a transaction to end before a call is told it nests one in another. */
const PATIENCE_MS = 10_000

/** Keeps the pool's own connections while calls are being taken back. */
export function keepOutside<T extends object>(pool: T): T {
  outside.add(pool)
  return pool
}

function textOf(query: unknown): string {
  if (typeof query === 'string') return query
  return String((query as { text?: unknown }).text ?? '')
}

/** One transaction at a time on the one connection, in the order they asked. */
class Turn {
  private last: Promise<void> = Promise.resolve()

  async take(): Promise<() => void> {
    const before = this.last
    let done: () => void = () => undefined
    this.last = new Promise<void>((resolve) => {
      done = resolve
    })
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('a database call waited inside another transaction')),
        PATIENCE_MS,
      )
    })
    try {
      await Promise.race([before, late])
    } catch (error) {
      done()
      throw error
    } finally {
      clearTimeout(timer)
    }
    return done
  }
}

/** A connection as the app sees it: its transactions are savepoints of the one outside. */
function facade(run: Query, turn: Turn) {
  let end: (() => void) | null = null
  const finish = async (how: string) => {
    if (end === null) return { rows: [] }
    const free = end
    end = null
    try {
      await run(how)
      // A setting made for the transaction outlives a savepoint's release; a real commit ends it.
      await run("select set_config('app.tenant_id', '', true)")
    } finally {
      free()
    }
    return { rows: [] }
  }
  const query: Query = async (...args) => {
    const text = textOf(args[0]).trim().toLowerCase()
    if (/^(begin|start transaction)\b/.test(text)) {
      end = await turn.take()
      await run('savepoint call')
      if (text.includes('read only')) await run('set transaction read only')
      return { rows: [] }
    }
    if (text === 'commit') return finish('release savepoint call')
    if (text === 'rollback') return finish('rollback to savepoint call; release savepoint call')
    if (end !== null) return run(...args)
    const free = await turn.take()
    try {
      await run('savepoint one')
      try {
        const answer = await run(...args)
        await run('release savepoint one')
        return answer
      } catch (error) {
        await run('rollback to savepoint one; release savepoint one')
        throw error
      }
    } finally {
      free()
    }
  }
  return {
    query,
    release: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
  }
}

/** The one connection. `takeBack` runs a call on it and rolls everything back. */
export class OneTransaction {
  private readonly client: pg.Client

  constructor(url: string) {
    this.client = new pg.Client({ connectionString: url, application_name: 'restro-access-record' })
  }

  async open(): Promise<void> {
    await this.client.connect()
  }

  async close(): Promise<void> {
    await this.client.end()
  }

  /** Runs `call` with every pool of the app on this connection, then rolls all of it back. */
  async takeBack<T>(call: () => Promise<T>): Promise<T> {
    const run = this.client.query.bind(this.client) as unknown as Query
    const turn = new Turn()
    await run('begin')
    prototype.connect = function (this: object, ...args: unknown[]) {
      if (outside.has(this)) return real.connect.apply(this, args)
      return Promise.resolve(facade(run, turn))
    }
    prototype.query = function (this: object, ...args: unknown[]) {
      if (outside.has(this)) return real.query.apply(this, args)
      return facade(run, turn).query(...args)
    }
    try {
      return await call()
    } finally {
      prototype.connect = real.connect
      prototype.query = real.query
      await run('rollback')
    }
  }
}
