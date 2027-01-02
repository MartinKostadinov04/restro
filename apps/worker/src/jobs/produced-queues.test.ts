// The guard of #1021: every job the web app can send has a queue at every worker's start, with
// the options of the job's own definition, and the list that says so stays in step with the jobs
// `buildJobs` registers. A job added to `JOB_PAYLOADS` without a queue here fails this file (and
// the compiler); a change to `buildJobs` that the needs do not follow fails it too.
import { tmpdir } from 'node:os'

import { JOB_PAYLOADS } from '@restro/core'
import { parseSealPublicKey } from '@restro/core/seal'
import { generateSealKeyPair, parseSealPrivateKey } from '@restro/core/seal-open'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkerConfig } from '../config'
import { hasPaymentProvider } from '../connectors'
import { createLogger } from '../logger'
import { buildJobs, idleQueues, type JobSettings, jobSettingsOf, PRODUCED_QUEUES } from './index'

const pair = generateSealKeyPair()
const KEYS = {
  publicKey: parseSealPublicKey(pair.publicKey),
  privateKey: parseSealPrivateKey(pair.privateKey),
}

const SETTINGS = [
  'sealKeys',
  'posSync',
  'send',
  'billIdKey',
  'paymentProvider',
  'catalogueUpload',
  'purge',
  'teamChat',
] as const satisfies readonly (keyof JobSettings)[]

/** Every combination of the settings a produced job may need: 2^8 workers. */
function everyCombination(): JobSettings[] {
  return Array.from({ length: 2 ** SETTINGS.length }, (_, bits) =>
    Object.fromEntries(SETTINGS.map((name, i) => [name, (bits & (1 << i)) !== 0])),
  ) as unknown as JobSettings[]
}

/** A worker configuration with exactly these settings; the payment provider is set in the env. */
function configOf(settings: JobSettings): WorkerConfig {
  return {
    databaseUrl: 'postgres://restro_app@localhost:1/none',
    purgeDatabaseUrl: settings.purge ? 'postgres://restro_purge@localhost:1/none' : null,
    workerId: 'produced-queues-test',
    healthPort: 0,
    privateHosts: [],
    logLevel: 'silent',
    prettyLogs: false,
    seal: settings.sealKeys ? KEYS : null,
    barsy: { env: 'test', allowedHostSuffixes: ['.example.com'], productionHosts: [] },
    sim: { env: 'test', allowHosts: [] },
    assets: { kind: 'local', dir: tmpdir() },
    publish: { kind: 'local', dir: tmpdir() },
    revealToken: null,
    billIdKey: settings.billIdKey ? 'a'.repeat(64) : null,
    posSync: settings.posSync,
    send: settings.send,
    catalogueUpload: settings.catalogueUpload ? { importDir: tmpdir(), controlToken: null } : null,
    ...(settings.teamChat
      ? {
          alerts: {
            telegramToken: '1:a-test-token',
            teamChatId: '-1',
            healthchecksUrl: null,
            vapid: null,
          },
        }
      : {}),
  } as WorkerConfig
}

function providerEnv(on: boolean): void {
  // The simulated provider stands for any: `hasPaymentProvider` and `paymentProviders` read
  // STRIPE_SECRET_KEY the same way (connectors.test.ts checks each provider's own setting).
  vi.stubEnv('STRIPE_SECRET_KEY', '')
  vi.stubEnv('WORKER_PAYMENTS_SIM', on ? 'on' : '')
  vi.stubEnv('PAYMENTS_ENV', 'test')
}

async function silentLog() {
  return createLogger({ level: 'silent', pretty: false, destination: { write: () => undefined } })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('PRODUCED_QUEUES (#1021)', () => {
  it('names every job the web app can send, once, and nothing else', () => {
    const names = PRODUCED_QUEUES.map(({ queue }) => queue.name)
    expect(new Set(names).size).toBe(names.length)
    expect([...names].sort()).toEqual(Object.keys(JOB_PAYLOADS).sort())
  })

  it('a worker with no setting at all still has a queue for every one of them', async () => {
    providerEnv(false)
    const settings = everyCombination()[0] as JobSettings
    expect(Object.values(settings).every((set) => !set)).toBe(true)
    const running = await buildJobs(configOf(settings), await silentLog())
    const idle = idleQueues(running, jobSettingsOf(configOf(settings), hasPaymentProvider()))
    const covered = new Set([...running.map((job) => job.name), ...idle.map((i) => i.queue.name)])
    for (const name of Object.keys(JOB_PAYLOADS)) expect(covered, name).toContain(name)
    // The two the ticket names: they get a queue, and the setting each lacks.
    expect(idle.find((i) => i.queue.name === 'purge-venue')?.needs).toEqual(['DATABASE_URL_PURGE'])
    expect(idle.find((i) => i.queue.name === 'payment-prepare')?.needs).toEqual([
      'WORKER_POS_SYNC=on',
      'STRIPE_SECRET_KEY or WORKER_PAYMENTS_SIM=on',
    ])
  })

  it('in every combination of settings: the needs are empty exactly for the jobs buildJobs runs, and a running job has the very options of its queue', async () => {
    const log = await silentLog()
    for (const settings of everyCombination()) {
      providerEnv(settings.paymentProvider)
      const config = configOf(settings)
      expect(jobSettingsOf(config, hasPaymentProvider())).toEqual(settings)
      const running = new Map((await buildJobs(config, log)).map((job) => [job.name, job]))
      for (const { queue, needs } of PRODUCED_QUEUES) {
        const where = `${queue.name} with ${JSON.stringify(settings)}`
        const job = running.get(queue.name)
        expect(job !== undefined, where).toBe(needs(settings).length === 0)
        if (job !== undefined) expect(job.options, where).toBe(queue.options)
      }
      const idle = idleQueues([...running.values()], settings)
      expect(
        idle.map((i) => i.queue.name),
        JSON.stringify(settings),
      ).toEqual(
        PRODUCED_QUEUES.filter(({ needs }) => needs(settings).length > 0).map((p) => p.queue.name),
      )
    }
  })

  it('a job list the caller chose: every other produced queue is created, naming no setting', () => {
    const [first] = PRODUCED_QUEUES
    const idle = idleQueues([{ name: first?.queue.name ?? '' }], null)
    expect(idle).toHaveLength(PRODUCED_QUEUES.length - 1)
    expect(idle.every(({ needs }) => needs.length === 0)).toBe(true)
  })
})
