// The message about a team account's passkey (#1541), on Postgres with the real pg-boss queue: one
// that can't be sent is tried again and goes out once, and it carries nothing private. Nothing is
// sent: the chat is a list.
import { randomUUID } from 'node:crypto'

import { JOB_NAMES, prepareJob, type TeamPasskeyJob } from '@restro/core'
import { createPool, type DbPool } from '@restro/db'
import { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { QUEUE_SCHEMA } from '../src/connection'
import { createTeamPasskeyJob, teamPasskeyQueue } from '../src/jobs/team-passkey'
import type { WorkerContext } from '../src/jobs/types'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  withOwnerClient,
} from './database'

allowSlowSetup()

describe.skipIf(!hasDatabase)('a team account’s passkey, told to the team (#1541)', () => {
  let db: TestDatabase
  let pool: DbPool
  let boss: PgBoss
  const userId = `us-${randomUUID()}`
  const byAddress = `us-${randomUUID()}`
  const sent: string[] = []
  let failures = 0

  const news = (change: Partial<TeamPasskeyJob> = {}): TeamPasskeyJob => ({
    userId,
    step: 'added',
    device: 'iPhone',
    at: '2027-01-02T10:00:00.000Z',
    ...change,
  })

  const send = async (data: TeamPasskeyJob) => {
    const prepared = prepareJob(JOB_NAMES.teamPasskey, data)
    await boss.send(JOB_NAMES.teamPasskey, prepared.data, { singletonKey: prepared.singletonKey })
  }

  const unfinished = async () =>
    withOwnerClient(db.ownerUrl, async (client) =>
      Number(
        (
          await client.query(
            `select count(*)::int as n from ${QUEUE_SCHEMA}.job where name = $1 and state <> 'completed'`,
            [JOB_NAMES.teamPasskey],
          )
        ).rows[0].n,
      ),
    )

  const allSent = () => expect.poll(unfinished, { timeout: 30_000, interval: 200 }).toBe(0)

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-team-passkey-tests', max: 2 })
    await withOwnerClient(db.ownerUrl, async (client) => {
      for (const [id, name] of [
        [userId, 'Ana Petrova'],
        [byAddress, 'someone@example.test'],
      ]) {
        await client.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
          id,
          name,
          `${id}@example.test`,
        ])
      }
    })
    boss = new PgBoss({
      connectionString: db.appUrl,
      schema: QUEUE_SCHEMA,
      createSchema: false,
      migrate: true,
      supervise: false,
      schedule: false,
      max: 2,
    })
    await boss.start()
    // The job's own queue, without the wait between two tries.
    const { retryDelayMax: _, ...options } = teamPasskeyQueue.options.queue ?? {}
    await boss.createQueue(JOB_NAMES.teamPasskey, {
      ...options,
      policy: teamPasskeyQueue.options.policy,
      retryDelay: 0,
      retryBackoff: false,
    })
    const job = createTeamPasskeyJob({
      notify: async (text) => {
        if (failures > 0) {
          failures -= 1
          throw new Error('the chat is down')
        }
        sent.push(text)
      },
    })
    await boss.work<object>(JOB_NAMES.teamPasskey, { pollingIntervalSeconds: 0.5 }, (jobs) =>
      job.handler(jobs, { pool } as WorkerContext),
    )
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await boss?.stop({ graceful: false })
    await pool?.end()
    await db?.drop()
  })

  it('a send that fails is tried again, and the message goes out once', async () => {
    failures = 2
    await send(news())
    await allSent()
    expect(failures).toBe(0)
    expect(sent.splice(0)).toEqual([
      'Ana Petrova added a passkey to a Restro team account: iPhone, 2 January 2027, 12:00. If that wasn’t them, end that account’s access to Restro’s team now.',
    ])
  })

  it('a removal, on a device the list has no name for', async () => {
    await send(news({ step: 'removed', device: null }))
    await allSent()
    expect(sent.splice(0)).toEqual([
      'Ana Petrova removed a passkey from a Restro team account: Another device, 2 January 2027, 12:00.',
    ])
  })

  it('never carries an address, also where that is the account’s name', async () => {
    await send(news({ userId: byAddress, step: 'removed' }))
    await allSent()
    expect(sent.splice(0)).toEqual([
      `Account ${byAddress} removed a passkey from a Restro team account: iPhone, 2 January 2027, 12:00.`,
    ])
  })
})
