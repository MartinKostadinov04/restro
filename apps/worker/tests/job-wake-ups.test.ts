// #1202: the worker listens for new jobs and polls only as a backstop. Real `startWorker`, pg-boss
// and Postgres. The worker's connections go through a small proxy of this file's own: it counts the
// fetches the worker sends per queue, drops the listening connection when a test asks for it, and
// can refuse to listen, as a pooler in transaction mode does.
//
// A queue whose polls (both kinds) are LONG_S apart can only be served in time by a wake-up.
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { type Db, PgBoss, type SendOptions } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { WorkerConfig } from '../src/config'
import { QUEUE_SCHEMA } from '../src/connection'
import { defineJob, type JobOptions } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { startWorker, type Worker } from '../src/worker'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  withOwnerClient,
} from './database'

allowSlowSetup()

/** Longer than any test here: a job on such a queue is never found by a poll. */
const LONG_S = 300
/**
 * How soon a woken worker takes a job, in the middle one of WOKEN_TRIES tries (some 20 ms on a quiet
 * machine). The middle one, so that one stall of a busy machine is not a failure; no poll could
 * bring any of them.
 */
const WOKEN_MS = 500
const WOKEN_TRIES = 5
/** The backstop of the queues whose jobs fall due later, and the room a loaded machine needs. */
const BACKSTOP_S = 2
const SLACK_MS = 1_500

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(what: string, done: () => boolean, ms: number) {
  const until = Date.now() + ms
  while (!done() && Date.now() < until) await sleep(10)
  if (!done()) throw new Error(`waited ${ms} ms for ${what}`)
}

/** A proxy to the test's Postgres. */
interface Proxy {
  readonly url: string
  /** Every statement the clients sent, in order. */
  readonly sent: string[]
  /** The connections that listen now. */
  readonly listening: Set<Socket>
  close(): Promise<void>
}

async function proxyTo(appUrl: string, refuseListen: boolean): Promise<Proxy> {
  const target = new URL(appUrl)
  const sent: string[] = []
  const listening = new Set<Socket>()
  const open = new Set<Socket>()
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname)
    for (const socket of [client, upstream]) {
      open.add(socket)
      socket.on('error', () => undefined)
      socket.on('close', () => {
        open.delete(socket)
        listening.delete(socket)
        client.destroy()
        upstream.destroy()
      })
    }
    client.on('data', (chunk) => {
      const text = chunk.toString('latin1')
      sent.push(text)
      if (text.includes('LISTEN "')) {
        if (refuseListen) {
          client.destroy()
          return
        }
        listening.add(client)
      }
      upstream.write(chunk)
    })
    upstream.on('data', (chunk) => client.write(chunk))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the proxy has no port')
  const url = new URL(appUrl)
  url.hostname = '127.0.0.1'
  url.port = String(address.port)
  return {
    url: url.toString(),
    sent,
    listening,
    close: async () => {
      for (const socket of open) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** Until `key` has run; answers how long after `from` that was. */
async function takenAfter(key: string, from: number): Promise<number> {
  await waitFor(`the job ${key}`, () => runsOf(key).length === 1, 10_000)
  return (runsOf(key)[0] ?? 0) - from
}

/** The middle of what `once` answers over WOKEN_TRIES tries. */
async function middleOf(once: (attempt: number) => Promise<number>): Promise<number> {
  const all: number[] = []
  for (let attempt = 0; attempt < WOKEN_TRIES; attempt++) all.push(await once(attempt))
  return all.sort((a, b) => a - b)[Math.floor(WOKEN_TRIES / 2)] ?? Number.POSITIVE_INFINITY
}

/** When each job ran, by the `key` it was sent with, in order. */
const ran = new Map<string, number[]>()
const runsOf = (key: string) => ran.get(key) ?? []
/** The keys whose first run fails. */
const failsOnce = new Set<string>()

const recording = (name: string, options: JobOptions) =>
  defineJob<{ key: string }>({
    name,
    options,
    async handler(jobs) {
      for (const { data } of jobs) {
        ran.set(data.key, [...runsOf(data.key), Date.now()])
        if (failsOnce.delete(data.key)) throw new Error('the first run fails')
      }
    },
  })

const onlyWoken = { pollingIntervalSeconds: LONG_S, notifyPollingIntervalSeconds: LONG_S }
const backstopped = { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: BACKSTOP_S }

const wokenJob = recording('wake-woken', { queue: { retryLimit: 0 }, work: onlyWoken })
const existingJob = recording('wake-existing', { queue: { retryLimit: 0 }, work: onlyWoken })
const lateJob = recording('wake-late', {
  queue: { retryLimit: 1, retryDelay: 1 },
  work: backstopped,
})
/** Fast polls, and a backstop too slow to serve it: taken in time only while the worker polls. */
const polledJob = recording('wake-polled', {
  queue: { retryLimit: 0 },
  work: { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: LONG_S },
})

const JOBS = [wokenJob, existingJob, lateJob, polledJob]

/** A pg-boss like the web app's producer (apps/web/src/server/jobs.ts). */
async function startProducer(url: string): Promise<PgBoss> {
  const producer = new PgBoss({
    connectionString: url,
    schema: QUEUE_SCHEMA,
    createSchema: false,
    migrate: false,
    supervise: false,
    schedule: false,
    max: 1,
  })
  producer.on('error', () => undefined)
  await producer.start()
  return producer
}

async function start(databaseUrl: string, lines: string[]): Promise<Worker> {
  const config = {
    databaseUrl,
    purgeDatabaseUrl: null,
    workerId: 'job-wake-ups-test',
    healthPort: 0,
    privateHosts: [],
    logLevel: 'debug',
    prettyLogs: false,
    seal: null,
    sim: { env: 'test', allowHosts: [] },
    assets: { kind: 'local', dir: tmpdir() },
    publish: { kind: 'local', dir: tmpdir() },
    revealToken: null,
    billIdKey: null,
    posSync: false,
    send: false,
  } as unknown as WorkerConfig
  const logger = await createLogger({
    level: 'debug',
    pretty: false,
    destination: { write: (line: string) => void lines.push(line) },
  })
  return startWorker(config, { logger, schedules: false, jobs: JOBS })
}

const listeningLines = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => 'listening' in line)

describe.skipIf(!hasDatabase)('a worker that listens for new jobs (#1202)', () => {
  let db: TestDatabase
  let proxy: Proxy
  let worker: Worker
  let producer: PgBoss
  let startedAt = 0
  const lines: string[] = []

  /** The fetches the worker sent for a queue since `from` (an index into `proxy.sent`). */
  const fetches = (queue: string, from: number) =>
    proxy.sent
      .slice(from)
      .filter((text) => text.includes('SKIP LOCKED') && text.includes(`j.name = '${queue}'`)).length

  /** Until the queue's worker has slept through a while: no fetch of its own is on the way. */
  async function idle(queue: string) {
    for (;;) {
      const from = proxy.sent.length
      await sleep(300)
      if (fetches(queue, from) === 0) return
    }
  }

  const send = (queue: string, key: string, options: SendOptions = {}) =>
    producer.send(queue, { key }, options)

  /** Runs `work` in a transaction of its own, as a service command queues its jobs. */
  async function inTransaction(work: (db: Db) => Promise<void>, end: 'commit' | 'rollback') {
    await withOwnerClient(db.appUrl, async (client) => {
      await client.query('begin')
      await work({ executeSql: (text, values) => client.query(text, values) })
      await client.query(end)
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    // A queue an earlier version made, without the option.
    const earlier = new PgBoss({
      connectionString: db.appUrl,
      schema: QUEUE_SCHEMA,
      createSchema: false,
      migrate: true,
      supervise: false,
      schedule: false,
    })
    earlier.on('error', () => undefined)
    await earlier.start()
    await earlier.createQueue(existingJob.name, { retryLimit: 0 })
    expect(await earlier.getQueue(existingJob.name)).toMatchObject({ notify: false })
    await earlier.stop({ graceful: false })

    proxy = await proxyTo(db.appUrl, false)
    worker = await start(proxy.url, lines)
    startedAt = Date.now()
    producer = await startProducer(db.appUrl)
    for (const job of JOBS) await idle(job.name)
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await producer?.stop({ graceful: false }).catch(() => undefined)
    await worker?.stop().catch(() => undefined)
    await proxy?.close()
    await db?.drop().catch(() => undefined)
  }, SETUP_TIMEOUT_MS)

  it('says once in the log that it listens', () => {
    expect(listeningLines(lines)).toEqual([expect.objectContaining({ level: 30, listening: true })])
  })

  it('takes a sent job at once', async () => {
    const middle = await middleOf(async (attempt) => {
      const sentAt = Date.now()
      await send(wokenJob.name, `plain-${attempt}`)
      return takenAfter(`plain-${attempt}`, sentAt)
    })
    expect(middle).toBeLessThan(WOKEN_MS)
  })

  it('takes a job sent in a transaction at the commit, not before it', async () => {
    const middle = await middleOf(async (attempt) => {
      const key = `committed-${attempt}`
      await idle(wokenJob.name)
      let committing = 0
      await inTransaction(async (tx) => {
        expect(await send(wokenJob.name, key, { db: tx })).not.toBeNull()
        // A wake-up before the commit would show as a fetch here, and find nothing.
        const from = proxy.sent.length
        await sleep(400)
        expect(fetches(wokenJob.name, from)).toBe(0)
        committing = Date.now()
      }, 'commit')
      return takenAfter(key, committing)
    })
    expect(middle).toBeLessThan(WOKEN_MS)
  })

  it('a rolled back transaction wakes no one and leaves no job', async () => {
    await idle(wokenJob.name)
    const from = proxy.sent.length
    await inTransaction(async (tx) => {
      expect(await send(wokenJob.name, 'rolled-back', { db: tx })).not.toBeNull()
    }, 'rollback')
    await sleep(1_000)
    expect(fetches(wokenJob.name, from)).toBe(0)
    // The next wake-up finds only its own job.
    await send(wokenJob.name, 'after-rollback')
    await waitFor('the next job', () => runsOf('after-rollback').length === 1, 10_000)
    await idle(wokenJob.name)
    expect(runsOf('rolled-back')).toEqual([])
  })

  it('jobs sent together in one transaction all run on their one wake-up', async () => {
    const keys = ['together-1', 'together-2', 'together-3', 'together-4', 'together-5']
    await inTransaction(async (tx) => {
      for (const key of keys) await send(wokenJob.name, key, { db: tx })
    }, 'commit')
    await waitFor('all five', () => keys.every((key) => runsOf(key).length === 1), 5_000)
  })

  it('a queue that existed without the option gets it, and wakes its worker', async () => {
    expect(await worker.boss.getQueue(existingJob.name)).toMatchObject({ notify: true })
    expect(await worker.boss.getQueue(`${existingJob.name}.dead`)).toMatchObject({ notify: false })
    const sentAt = Date.now()
    await send(existingJob.name, 'existing')
    await takenAfter('existing', sentAt)
  })

  it('a job that starts later is taken within the backstop of falling due', async () => {
    const sentAt = Date.now()
    await send(lateJob.name, 'late', { startAfter: 1 })
    await waitFor('the late job', () => runsOf('late').length === 1, 15_000)
    const after = (runsOf('late')[0] ?? 0) - sentAt
    expect(after).toBeGreaterThanOrEqual(990)
    expect(after).toBeLessThan(1_000 + BACKSTOP_S * 1000 + SLACK_MS)
  })

  it('a retry is taken within the backstop of falling due', async () => {
    failsOnce.add('retried')
    await send(lateJob.name, 'retried')
    await waitFor('the retry', () => runsOf('retried').length === 2, 15_000)
    const [first = 0, second = 0] = runsOf('retried')
    expect(second - first).toBeGreaterThanOrEqual(900)
    expect(second - first).toBeLessThan(1_000 + BACKSTOP_S * 1000 + SLACK_MS)
  })

  it('a lost listener is in the log, and made again', async () => {
    await idle(wokenJob.name)
    const before = lines.length
    expect(proxy.listening.size).toBe(1)
    for (const socket of proxy.listening) socket.destroy()
    await waitFor('the listener to close', () => proxy.listening.size === 0, 5_000)
    await send(wokenJob.name, 'sent-while-lost')
    await waitFor('the listener to come back', () => proxy.listening.size === 1, 10_000)
    // What was sent meanwhile is fetched when it is back.
    await waitFor('the job', () => runsOf('sent-while-lost').length === 1, 5_000)
    await idle(wokenJob.name)
    await send(wokenJob.name, 'after-lost')
    await takenAfter('after-lost', Date.now())
    expect(lines.slice(before).some((line) => line.includes('pg-boss error'))).toBe(true)
  })

  it('does not read every queue every few seconds for job flows, which Restro never sends', async () => {
    // pg-boss's own interval is 5 seconds: two of them, counted from the worker's start.
    await sleep(Math.max(0, startedAt + 11_000 - Date.now()))
    expect(proxy.sent.filter((text) => text.includes('flow_on')).length).toBeLessThanOrEqual(1)
  })
})

describe.skipIf(!hasDatabase)('a worker that cannot listen (#1202)', () => {
  let db: TestDatabase
  let proxy: Proxy
  let worker: Worker
  const lines: string[] = []

  beforeAll(async () => {
    db = await createTestDatabase()
    proxy = await proxyTo(db.appUrl, true)
    worker = await start(proxy.url, lines)
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await worker?.stop().catch(() => undefined)
    await proxy?.close()
    await db?.drop().catch(() => undefined)
  }, SETUP_TIMEOUT_MS)

  it('still takes jobs, by polling each queue at its own pace', async () => {
    expect(proxy.listening.size).toBe(0)
    for (const key of ['polled-1', 'polled-2']) {
      // Past the first fetch of the start, so a poll must find it.
      await sleep(700)
      const sentAt = Date.now()
      await worker.boss.send(polledJob.name, { key })
      await waitFor('the job', () => runsOf(key).length === 1, 10_000)
      expect((runsOf(key)[0] ?? 0) - sentAt).toBeLessThan(500 + SLACK_MS)
    }
  })

  it('says so once in the log, without the connection string', () => {
    expect(listeningLines(lines)).toEqual([
      expect.objectContaining({ level: 40, listening: false }),
    ])
    const log = lines.join('')
    expect(log).toContain('Failed to start LISTEN/NOTIFY listener')
    expect(log).not.toContain('postgres://')
    expect(log).not.toContain(new URL(db.appUrl).password)
  })
})
