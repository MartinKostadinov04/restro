// The convention every background job follows.
//
// To add a job:
//   1. Create apps/worker/src/jobs/<name>.ts that exports a JobDefinition made with defineJob().
//   2. Add it to the one list in apps/worker/src/jobs/index.ts.
// Nothing else: the registry (../registry.ts) creates the queue and its dead-letter queue, starts
// the worker and, when the job has a `schedule`, schedules it.
//
// A job the web app sends (`JOB_PAYLOADS` in core/jobs.ts) keeps its name and options in an
// exported `defineQueue()` constant that its definition spreads, and the constant is listed in
// `PRODUCED_QUEUES` (jobs/index.ts): the worker creates that queue even when its settings keep it
// from running the job, so the web app's send never fails for a missing queue (#1021).
//
// What the registry does for every job, so a job file does not repeat it:
//   - creates the queue `<name>` and a dead-letter queue `<name>.dead`; a job that fails after
//     its last retry is moved to `<name>.dead` (visible in the pg-boss dashboard);
//   - applies `options.queue` to the queue on every start, so a changed option takes effect on
//     the next deploy;
//   - wakes the job's workers when a job is sent to its queue (#1202), so `work` needs no fast
//     polling. A job that starts later (`startAfter`) or is retried after `retryDelay` wakes no one
//     when it falls due: it waits for the queue's next backstop poll, 30 seconds apart unless
//     `work.notifyPollingIntervalSeconds` says less (never under 5; jobs/backstops.test.ts);
//   - catches an error thrown by `handler`, logs it safely, and rethrows only a one-line summary
//     (so that the job record pg-boss stores never holds query parameters);
//   - for a job with a `schedule`, upserts the schedule; a schedule whose job was removed from
//     the list or lost its `schedule` is removed.
import type { DbPool } from '@restro/db'
import type { Db, Job, QueueOptions, QueuePolicy, WorkOptions } from 'pg-boss'
import type { WorkerStatus } from '../health'
import type { Logger } from '../logger'

/** What a handler may use. Database access goes through the scoped helpers of @restro/db. */
export interface WorkerContext {
  /** Pool of the app role. Pass it to `withSystem` (or `withTenant`); never query it directly. */
  readonly pool: DbPool
  /** Logger of this job run (already carries the worker id). Errors: `log.error({ err }, ...)`. */
  readonly log: Logger
  readonly workerId: string
  /** The version in apps/worker/package.json. */
  readonly version: string
  /** The clock; tests replace it. */
  readonly now: () => Date
  /** What GET /health reports. Only the heartbeat job writes to it. */
  readonly status: WorkerStatus
  /** Puts a job in the queue (pg-boss `send`). Returns null when the queue's policy drops it. */
  readonly queue: JobQueue
}

/** The one thing a job needs from pg-boss besides being run: sending another job. */
export interface JobQueue {
  send(
    name: string,
    data: object,
    /**
     * `startAfter`: seconds to wait before the job may start. `group`: the route queues' one run
     * at a time per key (`ONE_RUN_PER_GROUP_JOBS`). `db`: the caller's transaction, when the job
     * rides in it (a service command's `queueJobs`, #592).
     */
    options?: {
      singletonKey?: string
      startAfter?: number | undefined
      group?: { readonly id: string } | undefined
      db?: Db | undefined
    },
  ): Promise<string | null>
}

/** A recurring run. `cron` is a cron expression (five fields) or an RFC 5545 RRULE. */
export interface JobSchedule {
  readonly cron: string
  /** IANA time zone the expression is read in. Default: UTC. */
  readonly tz?: string
}

export interface JobOptions {
  /**
   * Settings of the queue: retries (`retryLimit`, `retryDelay`, `retryBackoff`), how long a run
   * may take (`expireInSeconds`) and how long finished jobs are kept (`deleteAfterSeconds`,
   * `retentionSeconds`). `deadLetter` and `notify` are set by the registry.
   */
  readonly queue: Omit<QueueOptions, 'deadLetter'>
  /**
   * pg-boss's queue policy, fixed when the queue is created (it cannot be changed later). The
   * barsy jobs use `exclusive`: one queued-or-running job per queue and singleton key.
   */
  readonly policy?: QueuePolicy
  /**
   * The policy the queue had before `policy` changed. pg-boss cannot change a queue's policy, so
   * the registry deletes a queue it finds still on this one and creates it again, then sends its
   * waiting jobs (queued, or waiting for a retry) again with their key, group and start time. A
   * job that was running then is lost with the old queue: its run goes on, but its retry and its
   * dead letter are gone. Any other policy found is left as it is, with an error in the log. A
   * one-off for a change of policy: remove it once every database has the queue on its new one.
   */
  readonly previousPolicy?: QueuePolicy
  /**
   * How the worker fetches: `batchSize`, `localConcurrency`, `pollingIntervalSeconds` (only while
   * the worker cannot listen for new jobs) and `notifyPollingIntervalSeconds` (the backstop while it
   * listens; default 30, see connection.ts).
   */
  readonly work?: WorkOptions
}

export interface JobDefinition<Data extends object = object> {
  /** Queue name: letters, digits, `_`, `-` and `.`. Must be unique. Do not end it in `.dead`. */
  readonly name: string
  readonly schedule?: JobSchedule
  /**
   * Runs a batch of jobs (a batch of one unless `options.work.batchSize` says more). Throwing
   * fails the whole batch and pg-boss retries it per `options.queue`. `job.signal` aborts when
   * the worker is shutting down past its grace period.
   */
  handler(jobs: Job<Data>[], context: WorkerContext): Promise<void>
  readonly options: JobOptions
}

/**
 * A job's queue without its handler: its name and options. Readable without the job's
 * credentials or connections, so the worker can create the queue of a job it does not run with
 * the very options the job's definition gives it (#1021).
 */
export interface QueueDefinition<Name extends string = string> {
  readonly name: Name
  readonly options: JobOptions
}

/** Identity function that type-checks a queue definition and keeps its name's literal type. */
export function defineQueue<Name extends string>(
  definition: QueueDefinition<Name>,
): QueueDefinition<Name> {
  return definition
}

/** Identity function that type-checks a job definition and infers its data type. */
export function defineJob<Data extends object = object>(
  definition: JobDefinition<Data>,
): JobDefinition<Data> {
  return definition
}
