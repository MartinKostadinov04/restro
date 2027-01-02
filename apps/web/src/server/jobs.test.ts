import { randomUUID } from 'node:crypto'

import { JOB_NAMES, newId, TEAM_PASSKEY_QUEUE } from '@restro/core'
import { PgBoss } from 'pg-boss'
import { describe, expect, it } from 'vitest'

import { closeJobProducer, enqueueJob, enqueueJobIn, type JobSender } from './jobs'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from './test-database'

const tenantId = newId('tn')
const integrationId = newId('in')
const venueId = newId('vn')

function recorder(answer: string | null = 'job-1') {
  const sent: { name: string; data: object; options: Parameters<JobSender['send']>[2] }[] = []
  const sender: JobSender = {
    async createQueue() {},
    async send(name, data, options) {
      sent.push({ name, data, options })
      return answer
    },
  }
  return { sent, sender }
}

describe('enqueueJob', () => {
  it('sends the validated payload with the integration and the venue as the singleton key', async () => {
    const { sent, sender } = recorder()
    const id = await enqueueJob(
      JOB_NAMES.barsyFullPull,
      { tenantId, integrationId, venueId },
      sender,
    )
    expect(id).toBe('job-1')
    expect(sent).toEqual([
      {
        name: 'barsy-full-pull',
        data: { tenantId, integrationId, venueId },
        options: { singletonKey: `${integrationId}:${venueId}` },
      },
    ])
  })

  it('sends an automatic publish with its merge delay and its own key and group, a manual one at once', async () => {
    const { sent, sender } = recorder()
    const menuId = newId('nd')
    const payload = { tenantId, menuId, venueId, actor: 'system' } as const
    await enqueueJob(JOB_NAMES.publishMenu, { ...payload, reason: 'auto_sync' }, sender)
    await enqueueJob(JOB_NAMES.publishMenu, { ...payload, reason: 'manual' }, sender)
    expect(sent.map((call) => call.options)).toEqual([
      {
        singletonKey: `${menuId}:${venueId}:auto`,
        startAfter: 30,
        group: { id: `${menuId}:${venueId}:auto` },
      },
      {
        singletonKey: `${menuId}:${venueId}:manual:new`,
        group: { id: `${menuId}:${venueId}:manual:new` },
      },
    ])
  })

  it('reports a job that is already queued or running as null', async () => {
    const { sender } = recorder(null)
    expect(await enqueueJob(JOB_NAMES.barsyConnect, { tenantId, integrationId }, sender)).toBeNull()
  })

  it('refuses a payload that does not match the job, and sends nothing', async () => {
    const { sent, sender } = recorder()
    await expect(enqueueJob(JOB_NAMES.barsyConnect, { tenantId } as never, sender)).rejects.toThrow(
      /invalid payload for job barsy-connect/,
    )
    await expect(
      enqueueJob(
        JOB_NAMES.barsyFullPull,
        { tenantId, integrationId, venueId: 'a-barsy-bid' } as never,
        sender,
      ),
    ).rejects.toThrow(/invalid payload/)
    expect(sent).toEqual([])
  })

  it('refuses keys a payload does not declare, so nothing extra (a password) is ever queued', async () => {
    const { sent, sender } = recorder()
    await expect(
      enqueueJob(
        JOB_NAMES.barsyConnect,
        { tenantId, integrationId, password: 'x' } as never,
        sender,
      ),
    ).rejects.toThrow(/invalid payload/)
    expect(sent).toEqual([])
  })
})

describe('enqueueJobIn', () => {
  it('sends the job through the caller’s transaction, so it commits with the write (#592)', async () => {
    const { sent, sender } = recorder()
    const db = { executeSql: async () => ({ rows: [] }) }
    const job = {
      tenantId,
      venueId,
      reservationId: newId('rv'),
      kind: 'reservation_cancelled',
      entry: 7,
    } as const
    expect(await enqueueJobIn(db, JOB_NAMES.guestEmail, job, sender)).toBe('job-1')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.name).toBe('guest-email')
    expect(sent[0]?.data).toEqual(job)
    expect(sent[0]?.options.db).toBe(db)
  })

  it('throws when the queue fails, so the caller’s transaction rolls back', async () => {
    const sender: JobSender = {
      async createQueue() {},
      send: async () => {
        throw new Error('queue unreachable')
      },
    }
    const db = { executeSql: async () => ({ rows: [] }) }
    await expect(
      enqueueJobIn(
        db,
        JOB_NAMES.guestEmail,
        { tenantId, venueId, reservationId: newId('rv'), kind: 'reservation_cancelled', entry: 1 },
        sender,
      ),
    ).rejects.toThrow('queue unreachable')
  })
})

describe.skipIf(!hasDatabase)('a team passkey job before the worker made its queue (#1541)', () => {
  it('is saved, with the queue’s retries', async () => {
    useTestServerEnvironment()
    const admin = new PgBoss({
      connectionString: process.env.DATABASE_URL ?? '',
      schema: 'pgboss',
      createSchema: false,
      migrate: true,
      supervise: false,
      schedule: false,
      max: 1,
    })
    const owner = openOwnerPool()
    const userId = `us-${randomUUID()}`
    await admin.start()
    try {
      if (await admin.getQueue(JOB_NAMES.teamPasskey)) {
        await admin.deleteQueue(JOB_NAMES.teamPasskey)
      }
      const id = await enqueueJobIn(
        {
          executeSql: async (text, values) => owner.query(text, values as unknown[]),
        },
        JOB_NAMES.teamPasskey,
        { userId, step: 'removed', device: null, at: new Date().toISOString() },
      )
      const { rows } = await owner.query(
        'select retry_limit, policy from pgboss.job where id = $1',
        [id],
      )
      expect(rows).toEqual([{ retry_limit: TEAM_PASSKEY_QUEUE.retryLimit, policy: 'exclusive' }])
    } finally {
      await owner.query("delete from pgboss.job where data ->> 'userId' = $1", [userId])
      await closeJobProducer()
      await admin.stop({ graceful: false })
      await owner.end()
    }
  }, 60_000)
})
