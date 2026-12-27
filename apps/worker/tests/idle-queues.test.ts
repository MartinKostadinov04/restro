// #1021: a worker whose settings keep it from running a job the web app can send still creates
// that job's queue and dead-letter queue at start, with the options of the job's own definition,
// and says once which setting the job lacks. The web app sends inside the caller's transaction,
// so a missing queue would fail the owner's action (purging a venue, a guest paying). Real
// Postgres and pg-boss; see tests/database.ts for when this file is skipped.
import { tmpdir } from 'node:os'

import { createPublishStore } from '@restro/assets'
import { JOB_NAMES } from '@restro/core'
import type { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkerConfig } from '../src/config'
import { createPaymentJobs, paymentPrepareQueue } from '../src/jobs/payments'
import { createPurgeJobs, purgeVenueQueue } from '../src/jobs/purge'
import type { QueueDefinition } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { startWorker, type Worker } from '../src/worker'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
} from './database'

allowSlowSetup()

/** What a queue's row says of its options, without its counts and times. */
async function optionsOf(boss: PgBoss, name: string) {
  const queue = await boss.getQueue(name)
  if (queue === null) return null
  const {
    name: _name,
    createdOn: _created,
    updatedOn: _updated,
    table: _table,
    ...rest
  } = queue as unknown as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(rest).filter(([key]) => !/Count$|Delta$|^delta|^singletonsActive$/.test(key)),
  )
}

const IDLE: readonly QueueDefinition[] = [purgeVenueQueue, paymentPrepareQueue]

describe.skipIf(!hasDatabase)('a worker without the purge role or a payment provider', () => {
  let db: TestDatabase
  let worker: Worker | undefined
  const lines: string[] = []
  const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  let config: WorkerConfig

  beforeAll(async () => {
    // No payment provider: neither the platform's Stripe key nor the simulated one.
    vi.stubEnv('STRIPE_SECRET_KEY', '')
    vi.stubEnv('WORKER_PAYMENTS_SIM', '')
    db = await createTestDatabase()
    config = {
      databaseUrl: db.appUrl,
      purgeDatabaseUrl: null,
      workerId: 'idle-queues-test',
      healthPort: 0,
      privateHosts: [],
      logLevel: 'debug',
      prettyLogs: false,
      seal: null,
      barsy: { env: 'test', allowedHostSuffixes: ['.example.com'], productionHosts: [] },
      sim: { env: 'test', allowHosts: [] },
      assets: { kind: 'local', dir: tmpdir() },
      publish: { kind: 'local', dir: tmpdir() },
      revealToken: null,
      billIdKey: null,
      posSync: true,
      send: false,
    } as WorkerConfig
    const logger = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void lines.push(line) },
    })
    // The jobs `buildJobs` registers for these settings: no purge job, no payment job.
    worker = await startWorker(config, { logger, schedules: false })
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await worker?.stop().catch(() => undefined)
    vi.unstubAllEnvs()
    await db?.drop().catch(() => undefined)
  }, SETUP_TIMEOUT_MS)

  it('creates purge-venue, payment-prepare and their dead-letter queues, with their own options', async () => {
    const boss = worker?.boss as PgBoss
    for (const { name, options } of IDLE) {
      expect(await boss.getQueue(`${name}.dead`), `${name}.dead`).not.toBeNull()
      expect(await boss.getQueue(name), name).toMatchObject({
        ...options.queue,
        policy: options.policy ?? 'standard',
        deadLetter: `${name}.dead`,
      })
    }
    expect(await boss.getQueue(JOB_NAMES.purgeVenue)).toMatchObject({ policy: 'short' })
  })

  it('warns once for each, naming the job and the setting it lacks, and no value', () => {
    const warnings = logged().filter(
      (line) =>
        line.msg === 'job not run by this worker: its queue exists, and what is sent to it waits',
    )
    expect(warnings.filter((line) => line.job === JOB_NAMES.purgeVenue)).toEqual([
      expect.objectContaining({ needs: ['DATABASE_URL_PURGE'] }),
    ])
    expect(warnings.filter((line) => line.job === JOB_NAMES.paymentPrepare)).toEqual([
      expect.objectContaining({ needs: ['STRIPE_SECRET_KEY or WORKER_PAYMENTS_SIM=on'] }),
    ])
    expect(lines.join('')).not.toContain(db.appUrl)
  })

  it('leaves the queues just as a worker that runs the jobs makes them', async () => {
    const boss = worker?.boss as PgBoss
    const before = await Promise.all(IDLE.map(({ name }) => optionsOf(boss, name)))
    await worker?.stop()
    worker = undefined

    const logger = await createLogger({
      level: 'silent',
      pretty: false,
      destination: { write: () => undefined },
    })
    const configured = [
      ...createPurgeJobs({
        // Never opened: no purge runs in this test.
        purgeDatabaseUrl: 'postgres://restro_purge@127.0.0.1:1/none',
        publishStore: await createPublishStore({ kind: 'local', dir: tmpdir() }),
        assetStore: { delete: async () => undefined },
        notify: null,
      }),
      ...createPaymentJobs({ sim: config.sim } as never),
    ].filter((job) => IDLE.some(({ name }) => name === job.name))
    expect(configured.map((job) => job.name).sort()).toEqual(IDLE.map(({ name }) => name).sort())
    worker = await startWorker(config, { logger, schedules: false, jobs: configured })
    const after = await Promise.all(IDLE.map(({ name }) => optionsOf(worker?.boss as PgBoss, name)))
    expect(after).toEqual(before)
  })
})
