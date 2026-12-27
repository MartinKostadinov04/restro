import type { Pool, PoolClient } from 'pg'

/**
 * Waits until `count` connections stand behind the locks `holder` has, directly or behind one
 * another (the second in a queue is blocked by the first, not by the holder). Core's test files run
 * side by side on one database, so a count of every waiting lock there would take another file's
 * wait for this test's own and let the holder go early.
 */
export async function untilWaitingBehind(
  owner: Pool,
  holder: PoolClient,
  count: number,
): Promise<void> {
  const { rows: own } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
  const deadline = Date.now() + 10_000
  for (;;) {
    const { rows } = await owner.query<{ waiting: number }>(
      `with recursive waits as (
         select pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))
         union
         select a.pid from pg_stat_activity a, waits w where w.pid = any(pg_blocking_pids(a.pid)))
       select count(*)::int as waiting from waits`,
      [own[0]?.pid],
    )
    const waiting = rows[0]?.waiting ?? 0
    if (waiting >= count) return
    if (Date.now() > deadline) {
      throw new Error(`${waiting} of ${count} connections waited for the held lock`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
