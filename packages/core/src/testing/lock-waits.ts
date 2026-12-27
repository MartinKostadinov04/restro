import type { Pool, PoolClient } from 'pg'

/**
 * How long a wait here goes on before it says what it was waiting for. Vitest's own limit of 5
 * seconds would end the test first and hide that, so a test that waits here has a limit of its
 * own: 30 seconds. A shorter wait would fail a machine that is only slow.
 */
const WAIT_MS = 10_000

/**
 * Asks `met` until it answers null; past the deadline, what it answered last is the error, with the
 * first of `failed` as its cause.
 */
async function until(
  met: () => Promise<string | null>,
  failed: readonly unknown[] = [],
): Promise<void> {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    const missing = await met()
    if (missing === null) return
    if (Date.now() > deadline) {
      throw new Error(missing, failed.length > 0 ? { cause: failed[0] } : undefined)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * Waits until `count` connections stand behind the locks `holder` has, directly or behind one
 * another (the second in a queue is blocked by the first, not by the holder). Core's test files run
 * side by side on one database, so a count of every waiting lock there would take another file's
 * wait for this test's own and let the holder go early. Returns the connections that wait.
 * `failed` holds the errors of commands that ended instead: a wait that times out names the first.
 */
export async function untilWaitingBehind(
  owner: Pool,
  holder: PoolClient,
  count: number,
  failed: readonly unknown[] = [],
): Promise<number[]> {
  const { rows: own } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
  let waiting: number[] = []
  await until(async () => {
    const { rows } = await owner.query<{ pid: number }>(
      `with recursive waits as (
         select pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))
         union
         select a.pid from pg_stat_activity a, waits w where w.pid = any(pg_blocking_pids(a.pid)))
       select pid from waits`,
      [own[0]?.pid],
    )
    waiting = rows.map((row) => row.pid)
    if (waiting.length >= count) return null
    return `${waiting.length} of ${count} connections waited for the held lock`
  }, failed)
  return waiting
}

/**
 * Waits until every one of `pids` stands still: `stopped` of them say so themselves, each of the
 * others waits for a lock another connection has.
 */
export async function untilNoneCanGoOn(
  owner: Pool,
  pids: readonly number[],
  stopped: () => number,
): Promise<void> {
  await until(async () => {
    // Read first: one that stops during the question below is then not counted twice.
    const before = stopped()
    const { rows } = await owner.query<{ blocked: number }>(
      `select count(*)::int as blocked from unnest($1::int[]) as pid
        where cardinality(pg_blocking_pids(pid)) > 0`,
      [pids],
    )
    const still = before + (rows[0]?.blocked ?? 0)
    if (still >= pids.length) return null
    return `${still} of ${pids.length} commands came to a stop before the first commit`
  })
}

/**
 * Starts `start` while another connection holds the lock that `lock` takes. Once it waits for that
 * lock, runs `meanwhile` in the holder's transaction, commits it and gives the answer of `start`.
 * Whatever fails, the lock is gone and `start` has ended when this returns. The test needs a limit
 * of 30 seconds.
 */
export async function startedBehind<T>(
  owner: Pool,
  [lock, values]: readonly [string, unknown[]],
  start: () => Promise<T>,
  meanwhile: (holder: PoolClient) => Promise<unknown>,
): Promise<T> {
  const holder = await owner.connect()
  const failed: unknown[] = []
  let settled: Promise<unknown> = Promise.resolve()
  try {
    await holder.query('begin')
    await holder.query(lock, values)
    const running = start()
    settled = running.catch((error: unknown) => failed.push(error))
    await untilWaitingBehind(owner, holder, 1, failed)
    await meanwhile(holder)
    await holder.query('commit')
    return await running
  } finally {
    // Ends the session, and the lock with it if a step above failed.
    holder.release(true)
    await settled
  }
}
