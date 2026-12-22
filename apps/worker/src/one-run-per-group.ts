// One run at a time per group inside this process, for the queues that fetch with
// `groupConcurrency: 1` (core/jobs.ts `ONE_RUN_PER_GROUP_JOBS`).
//
// pg-boss skips a job whose group has a run going, but two fetches in the same instant see neither's
// run and can each take a job of one group, when the group has two ready: a payment's retry that
// fell due, and the check its phone has just asked for. While every fetcher polled in its own time
// that was rare. A wake-up (#1202) makes all of a queue's fetchers fetch together, so it would be
// the usual case.
//
// The second job never waits here for the first: pg-boss counts a job's expiry from its fetch, so a
// job that waited would start with less time than a run needs. It is queued again instead
// (registry.ts `queueAgain`), and starts with its whole time once the group is free.
//
// Another worker process (two overlap during a deploy) is outside this: there the jobs' own guards
// hold, as before (apps/worker/src/jobs/payments.ts, "Should two runs meet").
import type { Job } from 'pg-boss'

/** Runs `run`, unless a run of the job's group is going: then answers false, and `run` never starts. */
export type OneRunPerGroup = (
  job: Pick<Job, 'groupId' | 'signal'> | undefined,
  run: () => Promise<void>,
) => Promise<boolean>

export function oneRunPerGroup(): OneRunPerGroup {
  const going = new Set<string>()
  return async (job, run) => {
    const group = job?.groupId
    if (job === undefined || group === undefined || group === null) {
      await run()
      return true
    }
    if (going.has(group)) return false
    going.add(group)
    // Async, so a run that throws before its first await frees its group like any failed run.
    const running = (async () => run())()
    // A run pg-boss has given up no longer holds its group, or a hung one would hold it for good.
    void Promise.race([running.catch(() => undefined), aborted(job.signal)]).then(() => {
      going.delete(group)
    })
    await running
    return true
  }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}
