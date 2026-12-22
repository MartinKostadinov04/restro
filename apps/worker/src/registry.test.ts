import { JOB_NAMES, newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import type { Job, JobWithMetadata, PgBoss } from 'pg-boss'
import { describe, expect, it } from 'vitest'

import { WorkerStatus } from './health'
import { connectionIdleCheckQueue } from './jobs/idle-check'
import { orderSendQueue } from './jobs/order-send'
import { paymentPrepareQueue } from './jobs/payments'
import { defineJob, type JobDefinition, type WorkerContext } from './jobs/types'
import { createLogger } from './logger'
import {
  assertValidJobs,
  createIdleQueues,
  deadLetterName,
  JobFailedError,
  registerJobs,
} from './registry'

const SECRET = 'jane.doe@example.com'

type Call = [method: string, ...args: unknown[]]

/** Records the pg-boss calls the registry makes. */
function fakeBoss(
  existingSchedules: { name: string; key: string }[] = [],
  existingPolicies: Record<string, string> = {},
  waiting: Record<string, Partial<JobWithMetadata<object>>[]> = {},
) {
  const calls: Call[] = []
  const handlers = new Map<string, (batch: Job<object>[]) => Promise<void>>()
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      calls.push([method, ...args])
    }
  const boss = {
    createQueue: record('createQueue'),
    updateQueue: record('updateQueue'),
    schedule: record('schedule'),
    unschedule: record('unschedule'),
    getSchedules: async () => existingSchedules,
    getQueue: async (name: string) => {
      calls.push(['getQueue', name])
      const policy = existingPolicies[name]
      return policy === undefined ? null : { name, policy }
    },
    deleteQueue: record('deleteQueue'),
    findJobs: async (name: string, options: unknown) => {
      calls.push(['findJobs', name, options])
      return waiting[name] ?? []
    },
    send: async (name: string, data: unknown, options: { singletonKey?: string }) => {
      calls.push(['send', name, data, options])
      // A second job of a key while one waits is the same job (`short`).
      const sent = calls.filter(
        ([method, queue, , other]) =>
          method === 'send' &&
          queue === name &&
          (other as { singletonKey?: string }).singletonKey === options.singletonKey,
      )
      return sent.length > 1 ? null : `job-${sent.length}`
    },
    work: async (
      name: string,
      options: unknown,
      handler: (batch: Job<object>[]) => Promise<void>,
    ) => {
      calls.push(['work', name, options])
      handlers.set(name, handler)
      return `fetcher-${calls.filter(([method]) => method === 'work').length}`
    },
    notifyWorker: (id: string) => {
      calls.push(['notifyWorker', id])
    },
  } as unknown as PgBoss
  return { boss, calls, handlers }
}

async function context() {
  const lines: string[] = []
  const log = await createLogger({
    level: 'debug',
    pretty: false,
    destination: { write: (line: string) => void lines.push(line) },
  })
  const ctx: WorkerContext = {
    pool: {} as DbPool,
    log,
    workerId: 'w1',
    version: '1.2.3',
    now: () => new Date('2026-10-08T12:00:00Z'),
    status: new WorkerStatus(),
    queue: { send: async () => null },
  }
  return { ctx, lines }
}

const job = (name: string, extra: Partial<JobDefinition> = {}) =>
  defineJob({
    name,
    options: { queue: { retryLimit: 1 } },
    async handler() {},
    ...extra,
  })

const batch = (...ids: string[]) => ids.map((id) => ({ id, retryCount: 0 }) as Job<object>)

describe('assertValidJobs', () => {
  it('accepts distinct, well-formed names', () => {
    expect(() => assertValidJobs([job('a'), job('barsy-reconcile'), job('x_y.z')])).not.toThrow()
  })

  it('rejects duplicates, odd characters and the reserved .dead suffix', () => {
    expect(() => assertValidJobs([job('a'), job('a')])).toThrow(/registered twice/)
    expect(() => assertValidJobs([job('has space')])).toThrow(/may only contain/)
    expect(() => assertValidJobs([job('a/b')])).toThrow(/may only contain/)
    expect(() => assertValidJobs([job('menu-publish.dead')])).toThrow(/reserved/)
  })
})

describe('registerJobs', () => {
  it('creates the dead-letter queue first, then the queue that points at it, then the worker', async () => {
    const { boss, calls } = fakeBoss()
    const { ctx } = await context()
    await registerJobs(
      boss,
      [job('menu-publish', { options: { queue: { retryLimit: 3 }, work: { batchSize: 5 } } })],
      ctx,
    )
    expect(deadLetterName('menu-publish')).toBe('menu-publish.dead')
    // The job's queue wakes its workers (#1202); the dead-letter queue has none.
    const queue = { retryLimit: 3, deadLetter: 'menu-publish.dead', notify: true }
    expect(calls.filter(([method]) => method !== 'getSchedules')).toEqual([
      ['createQueue', 'menu-publish.dead', { retentionSeconds: 2592000 }],
      ['updateQueue', 'menu-publish.dead', { retentionSeconds: 2592000 }],
      ['createQueue', 'menu-publish', queue],
      ['updateQueue', 'menu-publish', queue],
      ['work', 'menu-publish', { batchSize: 5 }],
    ])
  })

  it('schedules a job that has a schedule, in UTC unless told otherwise', async () => {
    const { boss, calls } = fakeBoss()
    const { ctx } = await context()
    await registerJobs(
      boss,
      [
        job('a', { schedule: { cron: '* * * * *' } }),
        job('b', { schedule: { cron: '0 12 * * *', tz: 'Europe/Sofia' } }),
        job('c'),
      ],
      ctx,
    )
    expect(calls.filter(([method]) => method === 'schedule')).toEqual([
      ['schedule', 'a', '* * * * *', null, { tz: 'UTC' }],
      ['schedule', 'b', '0 12 * * *', null, { tz: 'Europe/Sofia' }],
    ])
  })

  it('removes schedules of removed jobs and of jobs that lost their schedule, nothing else', async () => {
    const { boss, calls } = fakeBoss([
      { name: 'removed-job', key: '' },
      { name: 'removed-job', key: 'venue-1' },
      { name: 'lost-schedule', key: '' },
      { name: 'lost-schedule', key: 'venue-1' }, // dynamic, per-venue: kept
      { name: 'still-scheduled', key: '' },
    ])
    const { ctx } = await context()
    await registerJobs(
      boss,
      [job('lost-schedule'), job('still-scheduled', { schedule: { cron: '* * * * *' } })],
      ctx,
    )
    expect(calls.filter(([method]) => method === 'unschedule')).toEqual([
      ['unschedule', 'removed-job', ''],
      ['unschedule', 'removed-job', 'venue-1'],
      ['unschedule', 'lost-schedule', ''],
    ])
  })

  it('starts one fetcher per `localConcurrency`, and each looks again after its own job (#1202)', async () => {
    const { boss, calls, handlers } = fakeBoss()
    const { ctx } = await context()
    const work = { localConcurrency: 3, pollingIntervalSeconds: 1 }
    let fails = false
    await registerJobs(
      boss,
      [
        job('order-send', {
          options: { queue: {}, work },
          async handler() {
            calls.push(['ran'])
            if (fails) throw new Error('no')
          },
        }),
      ],
      ctx,
    )
    expect(calls.filter(([method]) => method === 'work')).toEqual(
      Array(3).fill(['work', 'order-send', { pollingIntervalSeconds: 1 }]),
    )
    calls.length = 0
    // The handler the last of the three was given.
    await handlers.get('order-send')?.(batch('j1'))
    fails = true
    await expect(handlers.get('order-send')?.(batch('j2'))).rejects.toThrow(JobFailedError)
    expect(calls).toEqual([
      ['ran'],
      ['notifyWorker', 'fetcher-3'],
      ['ran'],
      ['notifyWorker', 'fetcher-3'],
    ])
  })

  it("gives pg-boss each queue's polls, the backstop with them (#1202)", async () => {
    const { boss, calls } = fakeBoss()
    const { ctx } = await context()
    const queues = [paymentPrepareQueue, orderSendQueue, connectionIdleCheckQueue]
    await registerJobs(
      boss,
      queues.map(({ name, options }) => job(name, { options })),
      ctx,
    )
    for (const { name, options } of queues) {
      const { localConcurrency, ...work } = options.work ?? {}
      expect(work.notifyPollingIntervalSeconds, name).toBeGreaterThan(0)
      expect(calls.filter(([method, queue]) => method === 'work' && queue === name)).toEqual(
        Array(localConcurrency).fill(['work', name, work]),
      )
    }
  })

  it('refuses an invalid list before calling pg-boss', async () => {
    const { boss, calls } = fakeBoss()
    const { ctx } = await context()
    await expect(registerJobs(boss, [job('a'), job('a')], ctx)).rejects.toThrow(/twice/)
    expect(calls).toEqual([])
  })
  it("with schedules off, writes no schedule and leaves another worker's alone", async () => {
    const { boss, calls } = fakeBoss([
      { name: 'menu-publish-tick', key: '' },
      { name: 'reading', key: '' },
    ])
    const { ctx } = await context()
    await registerJobs(boss, [job('reading', { schedule: { cron: '* * * * *' } })], ctx, {
      schedules: false,
    })
    const scheduling = calls.filter(([method]) => method === 'schedule' || method === 'unschedule')
    expect(scheduling).toEqual([])
    expect(calls.some(([method, name]) => method === 'work' && name === 'reading')).toBe(true)
  })
})

describe('a queue whose policy changed (#286)', () => {
  const changed = (name: string) =>
    job(name, { options: { queue: {}, policy: 'short', previousPolicy: 'stately' } })
  const queueCalls = (calls: Call[], name: string) =>
    calls.filter(([method, queue]) => method !== 'work' && queue === name).map(([method]) => method)

  it('is deleted and created again when it is still on the previous policy', async () => {
    const { boss, calls } = fakeBoss([], { 'order-send': 'stately' })
    const { ctx, lines } = await context()
    await registerJobs(boss, [changed('order-send')], ctx)
    expect(queueCalls(calls, 'order-send')).toEqual([
      'getQueue',
      'findJobs',
      'deleteQueue',
      'createQueue',
      'updateQueue',
    ])
    expect(calls).toContainEqual([
      'createQueue',
      'order-send',
      { deadLetter: 'order-send.dead', notify: true, policy: 'short' },
    ])
    expect(lines.join('\n')).toContain('queue created again with its new policy')
  })

  it('sends its waiting jobs again into the new queue, with their key, group and start (#308)', async () => {
    const tenantId = newId('tn')
    const venueId = newId('vn')
    const menuId = newId('nd')
    const due = new Date('2026-11-06T12:00:30Z')
    const later = new Date('2026-11-06T12:01:30Z')
    const auto = { tenantId, menuId, venueId, reason: 'auto_sync', actor: 'system' }
    const autoKey = `${menuId}:${venueId}:auto`
    const name = JOB_NAMES.publishMenu
    const { boss, calls } = fakeBoss(
      [],
      { [name]: 'stately' },
      {
        [name]: [
          // The same publish waiting for its retry, listed first: the queued one is kept (one
          // waiting job of a key), with its own start.
          { id: 'b', state: 'retry', data: auto, singletonKey: autoKey, startAfter: later },
          { id: 'a', state: 'created', data: auto, singletonKey: autoKey, startAfter: due },
          // A payload that no longer validates is logged, never sent.
          { id: 'c', state: 'created', data: { tenantId }, singletonKey: 'old', startAfter: due },
        ],
      },
    )
    const { ctx, lines } = await context()
    await registerJobs(boss, [changed(name)], ctx)
    expect(queueCalls(calls, name)).toEqual([
      'getQueue',
      'findJobs',
      'deleteQueue',
      'createQueue',
      'updateQueue',
      'send',
      'send',
    ])
    expect(calls).toContainEqual([
      'send',
      name,
      auto,
      { singletonKey: autoKey, group: { id: autoKey }, startAfter: due },
    ])
    const log = lines.join('\n')
    expect(log).toContain('"waiting":3,"sent":1')
    expect(log).toContain('a waiting job could not be sent again')
  })

  it('is left alone once it has the new policy, and created when missing', async () => {
    const { boss, calls } = fakeBoss([], { 'order-send': 'short' })
    const { ctx } = await context()
    await registerJobs(boss, [changed('order-send'), changed('payment-check')], ctx)
    expect(calls.filter(([method]) => method === 'deleteQueue')).toEqual([])
    expect(queueCalls(calls, 'payment-check')).toEqual(['getQueue', 'createQueue', 'updateQueue'])
  })

  it('is never deleted on any other policy: that is logged as an error', async () => {
    const { boss, calls } = fakeBoss([], { 'order-send': 'exclusive' })
    const { ctx, lines } = await context()
    await registerJobs(boss, [changed('order-send')], ctx)
    expect(calls.filter(([method]) => method === 'deleteQueue')).toEqual([])
    expect(lines.join('\n')).toContain('queue has another policy than its job')
  })

  it('a job without a previous policy never reads the queue', async () => {
    const { boss, calls } = fakeBoss([], { 'menu-publish': 'exclusive' })
    const { ctx } = await context()
    await registerJobs(
      boss,
      [job('menu-publish', { options: { queue: {}, policy: 'stately' } })],
      ctx,
    )
    expect(calls.filter(([method]) => method === 'getQueue' || method === 'deleteQueue')).toEqual(
      [],
    )
  })
})

describe('createIdleQueues: the queue of a job this worker does not run (#1021)', () => {
  const definition = job('payment-prepare', {
    options: {
      policy: 'short',
      previousPolicy: 'stately',
      queue: { retryLimit: 5, expireInSeconds: 360 },
      work: { pollingIntervalSeconds: 1 },
    },
  })
  const { handler: _handler, ...queueOnly } = definition

  it('creates the same queues registerJobs creates for the running job, and no worker', async () => {
    const running = fakeBoss()
    await registerJobs(running.boss, [definition], (await context()).ctx)
    const idle = fakeBoss()
    await createIdleQueues(idle.boss, [queueOnly], [], (await context()).ctx)

    const queueCalls = (calls: Call[]) =>
      calls.filter(([method]) => method !== 'work' && method !== 'getSchedules')
    expect(queueCalls(idle.calls)).toEqual(queueCalls(running.calls))
    expect(idle.calls.map(([method]) => method)).toEqual([
      'createQueue',
      'updateQueue',
      'getQueue',
      'createQueue',
      'updateQueue',
    ])
    expect(idle.calls).toContainEqual([
      'createQueue',
      'payment-prepare',
      {
        retryLimit: 5,
        expireInSeconds: 360,
        deadLetter: 'payment-prepare.dead',
        notify: true,
        policy: 'short',
      },
    ])
  })

  it('moves a queue still on its previous policy over, as for a running job', async () => {
    const { boss, calls } = fakeBoss([], {
      'payment-prepare': 'stately',
    })
    await createIdleQueues(boss, [queueOnly], [], (await context()).ctx)
    expect(calls).toContainEqual(['deleteQueue', 'payment-prepare'])
  })

  it('refuses a name the running list has, or an invalid one, before calling pg-boss', async () => {
    const { boss, calls } = fakeBoss()
    const { ctx } = await context()
    await expect(createIdleQueues(boss, [queueOnly], [definition], ctx)).rejects.toThrow(
      /registered twice/,
    )
    await expect(
      createIdleQueues(boss, [{ ...queueOnly, name: 'a.dead' }], [], ctx),
    ).rejects.toThrow(/reserved/)
    expect(calls).toEqual([])
  })
})

describe('the handler the registry gives pg-boss', () => {
  it('runs the job with the context, a logger that carries the job name, and logs success', async () => {
    const { boss, handlers } = fakeBoss()
    const { ctx, lines } = await context()
    const seen: { workerId: string; ids: string[] }[] = []
    await registerJobs(
      boss,
      [
        job('ok', {
          async handler(jobs, context) {
            context.log.info('inside')
            seen.push({ workerId: context.workerId, ids: jobs.map((item) => item.id) })
          },
        }),
      ],
      ctx,
    )
    await handlers.get('ok')?.(batch('j1', 'j2'))
    expect(seen).toEqual([{ workerId: 'w1', ids: ['j1', 'j2'] }])
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(records.find((record) => record.msg === 'inside')).toMatchObject({ job: 'ok' })
    expect(records.find((record) => record.msg === 'job done')).toMatchObject({
      job: 'ok',
      jobIds: ['j1', 'j2'],
    })
  })

  it('logs a failure safely and rethrows only a summary', async () => {
    const { boss, handlers } = fakeBoss()
    const { ctx, lines } = await context()
    const cause = Object.assign(new Error('relation "x" does not exist'), {
      code: '42P01',
      detail: SECRET,
    })
    const wrapper = Object.assign(new Error(`Failed query: select\nparams: ${SECRET}`), {
      query: 'select',
      params: [SECRET],
      cause,
    })
    await registerJobs(
      boss,
      [
        job('bad', {
          async handler() {
            throw wrapper
          },
        }),
      ],
      ctx,
    )

    const rejection = await handlers
      .get('bad')?.(batch('j1'))
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(rejection).toBeInstanceOf(JobFailedError)
    const thrown = rejection as JobFailedError
    expect(thrown.message).toContain('42P01')
    expect(thrown.message).not.toContain(SECRET)
    expect(thrown.cause).toBeUndefined()
    expect(lines.join('')).not.toContain(SECRET)
    const failure = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record.msg === 'job failed')
    expect(failure).toMatchObject({ job: 'bad', jobIds: ['j1'], retryCount: 0 })
  })
})
