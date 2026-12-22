// #1202: how often each job's queue is polled while the worker listens for new jobs. An empty poll
// costs database traffic all day and night, so no job polls faster than every five seconds, and a
// job that polls faster than pg-boss's 30 seconds is named here with the wait that asks for it.
import { tmpdir } from 'node:os'

import { JOB_NAMES } from '@restro/core'
import { parseSealPublicKey } from '@restro/core/seal'
import { generateSealKeyPair, parseSealPrivateKey } from '@restro/core/seal-open'
import type { WorkOptions } from 'pg-boss'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { WorkerConfig } from '../config'
import { WAITED_FOR_BACKSTOP_SECONDS } from '../connection'
import { createLogger } from '../logger'
import { buildJobs, PRODUCED_QUEUES } from './index'
import type { QueueDefinition } from './types'

const pair = generateSealKeyPair()

/** A worker with every setting a job may need, so `buildJobs` returns every job there is. */
const EVERYTHING = {
  databaseUrl: 'postgres://restro_app@localhost:1/none',
  purgeDatabaseUrl: 'postgres://restro_purge@localhost:1/none',
  workerId: 'backstops-test',
  healthPort: 0,
  privateHosts: [],
  logLevel: 'silent',
  prettyLogs: false,
  seal: {
    publicKey: parseSealPublicKey(pair.publicKey),
    privateKey: parseSealPrivateKey(pair.privateKey),
  },
  barsy: { env: 'test', allowedHostSuffixes: ['.example.com'], productionHosts: [] },
  sim: { env: 'test', allowHosts: [] },
  assets: { kind: 'local', dir: tmpdir() },
  publish: { kind: 'local', dir: tmpdir() },
  backup: {
    databaseUrl: 'postgres://restro_backup@localhost:1/none',
    store: { kind: 'local', dir: tmpdir() },
    pgDumpPath: null,
  },
  alerts: {
    telegramToken: 'test-token',
    teamChatId: null,
    healthchecksUrl: 'https://watchdog.example.com/ping',
    vapid: null,
  },
  revealToken: null,
  billIdKey: 'a'.repeat(64),
  posSync: true,
  send: true,
  catalogueUpload: { importDir: tmpdir(), controlToken: null },
} as unknown as WorkerConfig

async function everyJob(): Promise<QueueDefinition[]> {
  vi.stubEnv('STRIPE_SECRET_KEY', '')
  vi.stubEnv('WORKER_PAYMENTS_SIM', 'on')
  vi.stubEnv('PAYMENTS_ENV', 'test')
  vi.stubEnv('MUSIC_SEARCH_API_KEY', 'test-key')
  const log = await createLogger({
    level: 'silent',
    pretty: false,
    destination: { write: () => undefined },
  })
  return buildJobs(EVERYTHING, log)
}

/** Seconds between two polls of a listening worker (pg-boss's attorney.js `applyPollingInterval`). */
const backstopOf = (work: WorkOptions = {}) =>
  work.notifyPollingIntervalSeconds ?? Math.max(30, work.pollingIntervalSeconds ?? 2)

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the backstop polls (#1202)', () => {
  it('this list holds every job there is', async () => {
    const names = (await everyJob()).map((job) => job.name)
    expect(names).toEqual(expect.arrayContaining(Object.values(JOB_NAMES)))
    for (const { queue } of PRODUCED_QUEUES) expect(names).toContain(queue.name)
  })

  it('no job polls faster than every 5 seconds while the worker listens', async () => {
    expect(WAITED_FOR_BACKSTOP_SECONDS).toBeGreaterThanOrEqual(5)
    for (const { name, options } of await everyJob()) {
      expect(backstopOf(options.work), name).toBeGreaterThanOrEqual(5)
    }
  })

  it('polls faster than every 30 seconds only where someone waits for a late job', async () => {
    const faster = (await everyJob())
      .map(({ name, options }) => [name, backstopOf(options.work)] as const)
      .filter(([, seconds]) => seconds < 30)
    expect(Object.fromEntries(faster)).toEqual({
      // Money, and the guest at their phone: retries from 2 s, the deadline check.
      [JOB_NAMES.paymentPrepare]: 5,
      [JOB_NAMES.paymentCheck]: 5,
      // The reading 2 s after a sent order.
      [JOB_NAMES.tableRead]: 5,
      // The probes that lift a pause, and the checks that find a POS dead.
      [JOB_NAMES.connectionProbe]: 5,
      [JOB_NAMES.connectionIdleCheck]: 5,
      // What guests read: sold out, table codes, the song queue, a menu published by itself.
      [JOB_NAMES.publishLive]: 5,
      [JOB_NAMES.publishTableTokens]: 5,
      [JOB_NAMES.publishSongQueue]: 5,
      [JOB_NAMES.publishMenu]: 5,
      // Never late: only against a lost wake-up.
      [JOB_NAMES.orderSend]: 10,
    })
  })
})
