// `job-runs-sweep` (#821, T58): runs a dead or hung worker left `running` are failed.
//
// A run (`job_runs`, the history the Integration tab shows) is opened `running` and closed by the
// job that opened it. When the worker stops mid-run, or a handler hangs (pg-boss's expiry does not
// abort a handler), nothing closes it, and the history says "running" for ever. This finds, in
// every organisation, the runs still `running` `JOB_RUN_STUCK_AFTER_MS` after their start and
// fails them with the note `run_interrupted` (core's `failStuckJobRuns`).
//
// The worker sends it at its start, the moment a dead worker's runs are known to be orphaned, and
// it runs every hour for the hung ones. A run younger than the threshold is never touched, so a
// second worker's live run is safe. The log carries counts only.
import { JOB_NAMES } from '@restro/core'
import { failStuckJobRuns } from '@restro/core/apply'
import { systemAuthority } from '@restro/core/system-authority'
import { authOrganization, type DbPool, withSystem } from '@restro/db'

import { defineJob } from './types'

/** What one sweep did. */
export interface JobRunsSweepReport {
  /** Runs failed, across every organisation. */
  readonly failed: number
  /** Organisations whose sweep threw; the others went on. */
  readonly errors: number
}

/** Fails every organisation's stuck runs; one organisation's error does not stop the rest. */
export async function sweepStuckJobRuns(
  pool: DbPool,
  now: Date,
  onError: (error: unknown) => void = () => undefined,
): Promise<JobRunsSweepReport> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  let failed = 0
  let errors = 0
  for (const { id } of organisations) {
    try {
      failed += await failStuckJobRuns(
        pool,
        systemAuthority({ tenantId: id, reason: 'upkeep' }),
        now,
      )
    } catch (error) {
      errors += 1
      onError(error)
    }
  }
  return { failed, errors }
}

export const jobRunsSweep = defineJob({
  name: JOB_NAMES.jobRunsSweep,
  schedule: { cron: '41 * * * *', tz: 'Europe/Sofia' },
  options: {
    // The next run comes within the hour; a missed one is not retried.
    queue: {
      retryLimit: 0,
      expireInSeconds: 10 * 60,
      retentionSeconds: 60 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 30 },
  },
  async handler(_jobs, context) {
    const report = await sweepStuckJobRuns(context.pool, context.now(), (error) =>
      context.log.warn({ err: error }, "an organisation's stuck runs could not be failed"),
    )
    if (report.failed + report.errors > 0) context.log.info(report, 'stuck job runs failed')
  },
})
