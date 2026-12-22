// One run at a time per group inside this process, for the queues that fetch with
// `groupConcurrency: 1` (core/jobs.ts `ONE_RUN_PER_GROUP_JOBS`).
//
// pg-boss skips a job whose group has a run going, but two fetches in the same instant see neither's
// run and can each take a job of one group, when the group has two ready: a payment's retry that
// fell due, and the check its phone has just asked for. While every fetcher polled in its own time
// that was rare. A wake-up (#1202) makes all of a queue's fetchers fetch together, so it would be
// the usual case. The second run waits here for the first instead of running beside it.
//
// Another worker process (two overlap during a deploy) is outside this: there the jobs' own guards
// hold, as before (apps/worker/src/jobs/payments.ts, "Should two runs meet").
import type { Job } from 'pg-boss'

/** Runs `run` once no other run of the job's group is going. */
export type OneRunPerGroup = (
  job: Pick<Job, 'groupId' | 'signal'> | undefined,
  run: () => Promise<void>,
) => Promise<void>

export function oneRunPerGroup(): OneRunPerGroup {
  const going = new Map<string, Promise<void>>()
  return async (job, run) => {
    const group = job?.groupId
    if (job === undefined || group === undefined || group === null) return run()
    for (let other = going.get(group); other !== undefined; other = going.get(group)) await other
    // pg-boss gave this job up while it waited (its time ran out, or the worker is stopping): it is
    // retried, so it must not start now.
    if (job.signal.aborted) throw new Error('the job ended while it waited for its group')
    const running = run()
    // A run pg-boss has given up no longer holds its group, or a hung one would hold it for good.
    const ended = Promise.race([running.catch(() => undefined), aborted(job.signal)]).then(() => {
      going.delete(group)
    })
    going.set(group, ended)
    await running
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}
