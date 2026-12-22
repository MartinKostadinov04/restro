// The worker process: pg-boss on our Postgres, the registered jobs, the health endpoint.
//
// Start order (any failure undoes what already started and rethrows):
//   1. health endpoint (an unusable port fails fast; probes see 503 "starting" until step 6);
//   2. the @restro/db pool, and one scoped transaction to prove the database is reachable and
//      that the role cannot bypass row-level security (UnsafeDatabaseRoleError otherwise). This
//      happens BEFORE pg-boss, so a mistaken owner URL never gets to create tables;
//   3. pg-boss with `createSchema: false` (the migration owner created schema `pgboss`; the app
//      role may only use and create in it) and `migrate: true` (pg-boss installs and upgrades
//      its own tables). It listens for new jobs on a connection of its own (#1202) and says in the
//      log whether that worked; where it did not, every queue is polled instead;
//   4. the jobs from jobs/index.ts (registry.ts), plus one immediate heartbeat so /health turns
//      green within seconds instead of after the first cron tick, and one `seal-table-codes` run
//      (#70) so a deploy moves the table codes still in plain at once, and one payment recovery
//      pass (#112) so a payment a dead worker left goes on at once;
//   5. the reveal endpoint, when REVEAL_SERVICE_TOKEN and the seal keys are set (reveal.ts); with
//      the same token, the payment connection endpoint where a provider is built, and the simulated
//      provider's control only where the process runs that provider (#597);
//   6. the Telegram long poll for Done presses, when TELEGRAM_BOT_TOKEN is set (#83);
//   7. "worker started".
//
// Stop order (stop() is idempotent; the signal handling lives in shutdown.ts):
//   1. /health starts answering 503 "stopping"; the Telegram poll stops;
//   2. `boss.stop({ graceful: true, timeout: 20000 })`: no new work is fetched, running jobs get
//      up to 20 seconds to finish, then are failed and retried by the next worker; pg-boss's own
//      pool is closed;
//   3. the @restro/db pool is closed;
//   4. the health endpoint is closed last, so the process stays probe-able until the end.
import { JOB_NAMES } from '@restro/core'
import { createPool, type DbPool, withSystem } from '@restro/db'
import { PgBoss } from 'pg-boss'
import { createTelegramClient } from './alerts/telegram'
import { linkSecretOf } from './alerts/telegram-link'
import { createTelegramApi } from './alerts/telegram-link-api'
import { type Poller, startTelegramPoller } from './alerts/telegram-poller'
import type { WorkerConfig } from './config'
import { APP_POOL_MAX, QUEUE_POOL_MAX, QUEUE_SCHEMA } from './connection'
import { hasPaymentProvider, paymentProviders, simPayControl, simulatedForms } from './connectors'
import { WorkerStatus } from './health'
import { type HealthServer, startHealthServer } from './health-server'
import { buildJobs, idleQueues, jobSettingsOf } from './jobs'
import type { JobDefinition, WorkerContext } from './jobs/types'
import { WORKER_HEARTBEAT_JOB } from './jobs/worker-heartbeat'
import type { Logger } from './logger'
import { createConnectionApi } from './payments/connection-api'
import { createIdleQueues, registerJobs } from './registry'
import { reveal } from './reveal'
import { WORKER_VERSION } from './version'

/** How long running jobs get to finish when the worker stops. */
export const SHUTDOWN_TIMEOUT_MS = 20_000

export interface StartWorkerOptions {
  readonly logger: Logger
  /** The jobs to run. Default: the list in jobs/index.ts. Tests pass their own. */
  readonly jobs?: readonly JobDefinition[]
  /**
   * False for a worker beside the deployment's own on the same queue (the e2e pay harness): it
   * leaves the schedules alone (registry.ts). Default true.
   */
  readonly schedules?: boolean
  readonly now?: () => Date
  readonly version?: string
}

export interface Worker {
  readonly boss: PgBoss
  readonly status: WorkerStatus
  /** The port GET /health listens on. */
  readonly healthPort: number
  /** Stops the worker (see the header). Safe to call more than once. */
  stop(): Promise<void>
}

/** pg-boss's warning when it cannot listen for new jobs, so it only polls. */
const NOT_LISTENING_WARNING = 'listen_notify_unavailable'

function saysNotListening(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === NOT_LISTENING_WARNING
  )
}

/** Warning payloads can hold SQL and values (pg-boss's slow_query); keep numbers and booleans. */
function safeWarningData(data: unknown): Record<string, number | boolean> {
  if (typeof data !== 'object' || data === null) return {}
  return Object.fromEntries(
    Object.entries(data).filter(
      (entry): entry is [string, number | boolean] =>
        typeof entry[1] === 'number' || typeof entry[1] === 'boolean',
    ),
  )
}

/**
 * Gives the simulated payment provider's control a route on the health server (#597), only where
 * this process runs the simulated provider and the service token is set; true when it did. Anywhere
 * else nothing is set, so the server has no route for it at all (D67: absent, not merely refused).
 * In production with the simulator named it throws, as the provider does.
 */
export function mountSimPayControl(
  health: Pick<HealthServer, 'setSimPayControlHandler'>,
  env: NodeJS.ProcessEnv,
  token: string | null,
  log: Logger,
): boolean {
  const control = simPayControl(env, log)
  if (control === null || token === null) return false
  health.setSimPayControlHandler({
    token,
    handle: control,
    failed: (error) => log.error({ err: error }, 'a simulated provider control request failed'),
  })
  return true
}

export async function startWorker(
  config: WorkerConfig,
  options: StartWorkerOptions,
): Promise<Worker> {
  const log = options.logger.child({ workerId: config.workerId })
  const now = options.now ?? (() => new Date())
  const version = options.version ?? WORKER_VERSION
  const status = new WorkerStatus()

  let health: HealthServer | undefined
  let pool: DbPool | undefined
  let boss: PgBoss | undefined
  let poller: Poller | undefined

  /** Closes whatever was opened. Every step runs; the first failure is rethrown at the end. */
  async function closeAll(graceful: boolean): Promise<void> {
    health?.setRevealHandler(null)
    health?.setSimPayControlHandler(null)
    const failures: unknown[] = []
    const attempt = async (what: string, close: () => Promise<unknown>) => {
      try {
        await close()
      } catch (error) {
        failures.push(error)
        log.error({ err: error }, `could not close ${what}`)
      }
    }
    if (poller) await attempt('the Telegram poll', () => (poller as Poller).stop())
    if (boss) {
      const queue = boss
      await attempt('pg-boss', () => queue.stop({ graceful, timeout: SHUTDOWN_TIMEOUT_MS }))
    }
    status.setPgBoss('stopped')
    if (pool) await attempt('the database pool', () => (pool as DbPool).end())
    if (health) await attempt('the health endpoint', () => (health as HealthServer).close())
    if (failures.length > 0) throw failures[0]
  }

  try {
    // Before anything is opened: a bad asset store setting stops the start here.
    const jobs = options.jobs ?? (await buildJobs(config, log))
    health = await startHealthServer(config.healthPort, () => status.report(now()), {
      privateHosts: config.privateHosts,
    })

    pool = createPool(config.databaseUrl, {
      max: APP_POOL_MAX,
      applicationName: 'restro-worker',
      onIdleError: (error) => log.error({ err: error }, 'idle database connection failed'),
    })
    await withSystem(pool, async () => undefined)

    boss = new PgBoss({
      connectionString: config.databaseUrl,
      schema: QUEUE_SCHEMA,
      createSchema: false,
      migrate: true,
      max: QUEUE_POOL_MAX,
      application_name: 'restro-worker-queue',
      // A sent job wakes its queue's workers, which otherwise poll only as a backstop (#1202). Every
      // queue opts in (registry.ts). A listener lost later is logged as a pg-boss error and made
      // again by pg-boss; the backstop polls go on meanwhile.
      useListenNotify: true,
      // pg-boss's flow resolver reads every queue at this interval (its default: 5 seconds) to
      // start jobs that depend on other jobs. Restro sends no such job; lower this before one is.
      flowIntervalSeconds: 60 * 60,
    })
    let listening = true
    boss.on('error', (error) => log.error({ err: error }, 'pg-boss error'))
    boss.on('warning', (warning) => {
      if (saysNotListening(warning.data)) listening = false
      log.warn({ warning: warning.message, ...safeWarningData(warning.data) }, 'pg-boss warning')
    })
    boss.on('stopped', () => status.setPgBoss('stopped'))
    await boss.start()
    status.setPgBoss('started')
    // Once per start: pg-boss does not try again to listen when the first try failed.
    if (listening) {
      log.info({ listening }, 'listening for new jobs: queues are polled only as a backstop')
    } else {
      log.warn({ listening }, 'not listening for new jobs: every queue is polled until a restart')
    }

    const context: WorkerContext = {
      pool,
      log,
      workerId: config.workerId,
      version,
      now,
      status,
      queue: boss,
    }
    await registerJobs(boss, jobs, context, { schedules: options.schedules ?? true })
    // Every queue the web app can send to exists, also a job's this worker does not run (#1021):
    // the web app sends inside the owner's transaction, so a missing queue would fail the action.
    // Each gets its job's own options; what is sent to it waits for a worker that runs the job.
    const idle = idleQueues(
      jobs,
      options.jobs === undefined ? jobSettingsOf(config, hasPaymentProvider()) : null,
    )
    await createIdleQueues(
      boss,
      idle.map(({ queue }) => queue),
      jobs,
      context,
    )
    for (const { queue, needs } of idle) {
      log.warn(
        { job: queue.name, needs },
        'job not run by this worker: its queue exists, and what is sent to it waits',
      )
    }
    if (jobs.some((job) => job.name === WORKER_HEARTBEAT_JOB)) {
      await boss.send(WORKER_HEARTBEAT_JOB, {})
    }
    if (jobs.some((job) => job.name === JOB_NAMES.sealTableCodes)) {
      await boss.send(JOB_NAMES.sealTableCodes, {})
    }
    // The deleted venues' guest files (#819) are withdrawn at once: a deletion whose jobs the queue
    // could not take while it was down is repaired now, not within the hour.
    if (jobs.some((job) => job.name === JOB_NAMES.publishWithdrawTick)) {
      await boss.send(JOB_NAMES.publishWithdrawTick, {})
    }
    // Runs a dead worker left `running` (#821) are failed now, not within the hour.
    if (jobs.some((job) => job.name === JOB_NAMES.jobRunsSweep)) {
      await boss.send(JOB_NAMES.jobRunsSweep, {})
    }
    // The payment recovery (#112) runs at once: a payment a dead worker left goes on now.
    if (jobs.some((job) => job.name === JOB_NAMES.paymentRecoveryTick)) {
      await boss.send(JOB_NAMES.paymentRecoveryTick, {})
    }
    if (config.revealToken !== null && config.seal !== null) {
      const deps = { pool, privateKey: config.seal.privateKey }
      health.setRevealHandler({
        token: config.revealToken,
        reveal: (request) => reveal(deps, request),
        failed: (error) => log.error({ err: error }, 'a reveal failed'),
      })
    } else if (config.revealToken !== null) {
      log.warn('REVEAL_SERVICE_TOKEN is set without the seal keys: the reveal endpoint is off')
    }
    // The owner's "Connect payments" (#109): the web app asks here for the provider's hosted onboarding
    // link and for the account to be read back, over the private network, with the reveal token as
    // a bearer. The provider's keys never leave this process.
    const providers = paymentProviders()
    if (config.revealToken !== null && providers.size > 0) {
      const api = createConnectionApi({ pool, log, providers, simulatedForms: simulatedForms() })
      health.setConnectionHandler({
        token: config.revealToken,
        handle: api,
        failed: (error) => log.error({ err: error }, 'a payment connection request failed'),
      })
    }
    // The simulated provider's control (#597): a walk or an e2e run makes its next hold, capture or
    // release refuse, or the next card be declined, from outside this process. Only where this
    // process runs the simulated provider (`simPayControl` is null anywhere else, and throws in
    // production): elsewhere the route does not exist.
    mountSimPayControl(health, process.env, config.revealToken, log)
    // "Done" from the venue's Telegram group (#83): long polling, so no public endpoint.
    const telegramToken = config.alerts?.telegramToken ?? null
    if (telegramToken !== null) {
      const telegram = createTelegramClient({ token: telegramToken })
      poller = startTelegramPoller({
        pool,
        telegram,
        log,
        now,
        linkSecret: linkSecretOf(config),
      })
      // The owner's "Link Telegram" (#87): the web app asks here for a link to open, over the
      // private network, with the same token as the reveal endpoint. The link is signed with the
      // bot's own token, which the web app doesn't hold (RR-10).
      if (config.revealToken !== null) {
        const api = createTelegramApi({ pool, telegram, secret: telegramToken, now })
        health.setTelegramHandler({
          token: config.revealToken,
          handle: api,
          failed: (error) => log.error({ err: error }, 'a Telegram link request failed'),
        })
      }
    }
  } catch (error) {
    // Nothing is running yet that needs a grace period.
    await closeAll(false).catch(() => undefined)
    throw error
  }

  log.info({ version, pgboss: status.pgboss, healthPort: health.port }, 'worker started')

  let stopping: Promise<void> | undefined
  return {
    boss,
    status,
    healthPort: health.port,
    stop() {
      stopping ??= (async () => {
        log.info('worker stopping')
        status.setPgBoss('stopping')
        await closeAll(true)
        log.info('worker stopped')
      })()
      return stopping
    },
  }
}
