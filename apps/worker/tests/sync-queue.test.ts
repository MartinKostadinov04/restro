// The sync jobs on the real queue (pg-boss on Postgres, as restro_app): queues created with the
// `exclusive` policy and a dead-letter queue, the one-minute schedule (tz Europe/Sofia) that
// replaced the two fixed ones, one pull at a time per integration however many senders there are,
// a job travelling the queue end to end, and the tick that decides which venues get a pull. MSW
// answers for barsy; nothing leaves the machine.
import { tmpdir } from 'node:os'

import { JOB_NAMES, prepareJob } from '@restro/core'
import { tryAdvisoryLock } from '@restro/db'
import { PgBoss } from 'pg-boss'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { WorkerConfig } from '../src/config'
import { QUEUE_SCHEMA } from '../src/connection'
import { buildJobs } from '../src/jobs'
import { createBarsyJobs } from '../src/jobs/barsy'
import { createLogger } from '../src/logger'
import { pullLockName } from '../src/sync/pull-lock'
import { startWorker, type Worker } from '../src/worker'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { createWorld, type World } from './world'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await check()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`)
    await sleep(200)
  }
}

allowSlowSetup()

describe.skipIf(!hasDatabase)('sync jobs on pg-boss', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  let worker: Worker

  beforeAll(async () => {
    db = await createTestDatabase()
    fake.listen()
    // A database that an earlier version of the worker ran on: its two fixed schedules are in
    // pg-boss, and the new worker must remove them when it starts.
    const earlier = new PgBoss({
      connectionString: db.appUrl,
      schema: QUEUE_SCHEMA,
      createSchema: false,
      migrate: true,
    })
    await earlier.start()
    for (const [name, cron] of [
      ['barsy-incremental-tick', '*/5 * * * *'],
      ['barsy-full-pull-tick', '0 12 * * *'],
    ] as const) {
      await earlier.createQueue(name)
      await earlier.schedule(name, cron, null, { tz: 'Europe/Sofia' })
    }
    await earlier.stop({ graceful: true, timeout: 5_000 })
    world = await createWorld(fake, { database: db })
    const logger = await createLogger({
      level: 'silent',
      pretty: false,
      destination: { write: () => undefined },
    })
    const policy = { env: 'test', allowedHostSuffixes: ['.barsyonline.com'], productionHosts: [] }
    const config: WorkerConfig = {
      databaseUrl: db.appUrl,
      purgeDatabaseUrl: null,
      workerId: 'sync-queue-test',
      healthPort: 0,
      privateHosts: [],
      logLevel: 'silent',
      prettyLogs: false,
      seal: world.keys,
      barsy: policy as WorkerConfig['barsy'],
      sim: { env: 'test', allowHosts: [] },
      assets: { kind: 'local', dir: tmpdir() },
      publish: { kind: 'local', dir: tmpdir() },
      revealToken: null,
      billIdKey: null,
      posSync: true,
      send: false,
    }
    worker = await startWorker(config, {
      logger,
      jobs: createBarsyJobs({
        keys: world.keys,
        policy: config.barsy,
        store: world.env.store,
        limiters: world.env.limiters,
        // A full pull that finds another pull running gives up quickly in this test.
        pullLockWaitMs: 300,
        pullLockPollMs: 50,
      }),
    })
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await worker?.stop()
    await world?.close()
    fake.close()
    await db?.drop()
  })

  it('creates the queues with the exclusive policy and a dead-letter queue each', async () => {
    for (const name of [
      JOB_NAMES.barsyConnect,
      JOB_NAMES.barsyFullPull,
      JOB_NAMES.barsyIncremental,
      JOB_NAMES.assetFetch,
    ]) {
      const queue = await worker.boss.getQueue(name)
      expect(queue, name).toMatchObject({ policy: 'exclusive', deadLetter: `${name}.dead` })
      expect(await worker.boss.getQueue(`${name}.dead`)).not.toBeNull()
    }
    // The tick is a plain queue.
    expect(await worker.boss.getQueue(JOB_NAMES.barsySyncTick)).toMatchObject({
      policy: 'standard',
    })
  })

  it('has one schedule, a tick every minute in Europe/Sofia, and removed the two old ones at start', async () => {
    const schedules = (await worker.boss.getSchedules()).filter(
      (schedule) => schedule.name.startsWith('barsy-') && schedule.name.endsWith('-tick'),
    )
    expect(schedules.map((schedule) => schedule.name)).toEqual([JOB_NAMES.barsySyncTick])
    expect(schedules[0]).toMatchObject({ cron: '* * * * *', timezone: 'Europe/Sofia' })
    const names = (await worker.boss.getSchedules()).map((schedule) => schedule.name)
    expect(names).not.toContain('barsy-incremental-tick')
    expect(names).not.toContain('barsy-full-pull-tick')
  })

  it('a full pull that finds another pull running is queued again, and the real queue takes it', async () => {
    // The running job holds its own singleton key (integration and venue), and the exclusive
    // policy drops a second job with it (send returns null). The copy is accepted because its key
    // is its own.
    const job = prepareJob(JOB_NAMES.barsyFullPull, {
      tenantId: world.tenantId,
      integrationId: world.integrationId,
      venueId: world.venueId,
    })
    const held = await tryAdvisoryLock(world.pool, pullLockName(world.integrationId))
    if (held === null) throw new Error('the pull lock was not free')
    try {
      expect(
        await worker.boss.send(JOB_NAMES.barsyFullPull, job.data, {
          singletonKey: job.singletonKey,
        }),
      ).toEqual(expect.any(String))
      const jobs = await waitFor('the full pull to be queued again', async () => {
        const rows = await world.query<{
          state: string
          singleton_key: string | null
          in_a_minute: boolean
        }>(
          `select state, singleton_key, start_after > now() + interval '50 seconds' as in_a_minute
           from pgboss.job where name = $1 order by created_on`,
          [JOB_NAMES.barsyFullPull],
        )
        // The handler queues the copy and only then completes: wait for both, or a busy machine
        // reads the first job while it is still active.
        return rows.length === 2 && rows[0]?.state === 'completed' ? rows : undefined
      })
      expect(jobs[0]).toMatchObject({ state: 'completed', singleton_key: job.singletonKey })
      expect(jobs[1]?.state).toBe('created')
      expect(jobs[1]?.singleton_key).toMatch(new RegExp(`^${job.singletonKey}:later:\\d+$`))
      expect(jobs[1]?.in_a_minute).toBe(true)
      const [run] = await world.query<{
        status: string
        details: { note_codes?: { code: string; count?: number }[] } | null
      }>(
        `select status, details from restro.job_runs
         where integration_id = $1 and kind = 'barsy_full_pull'`,
        [world.integrationId],
      )
      expect(run?.status).toBe('completed')
      expect(run?.details?.note_codes).toEqual([{ code: 'full_read_deferred', count: 60 }])
    } finally {
      await held.release()
      // Leave the queue as the next test expects it.
      await world.query(`delete from pgboss.job where name = $1`, [JOB_NAMES.barsyFullPull])
      await world.query(`delete from restro.job_runs where integration_id = $1`, [
        world.integrationId,
      ])
    }
  })

  it('two pulls of one venue are never queued at once; another venue or integration is not dropped (CF-16)', async () => {
    await worker.boss.offWork(JOB_NAMES.barsyFullPull)
    const base = { tenantId: world.tenantId, venueId: world.venueId }
    const mine = prepareJob(JOB_NAMES.barsyFullPull, {
      ...base,
      integrationId: world.integrationId,
    })
    const send = (job: typeof mine) =>
      worker.boss.send(JOB_NAMES.barsyFullPull, job.data, { singletonKey: job.singletonKey })

    const first = await send(mine)
    expect(first).toEqual(expect.any(String))
    // The web app's "Sync now", the daily tick, an incremental run that saw the tree change:
    // whoever sends, a second pull of the same venue is dropped.
    expect(await send(mine)).toBeNull()
    expect(await send(mine)).toBeNull()

    // Another venue of the same integration (T50): its pull is queued, never dropped for this one.
    const secondVenue = prepareJob(JOB_NAMES.barsyFullPull, {
      ...base,
      integrationId: world.integrationId,
      venueId: world.venueId.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')),
    })
    expect(await send(secondVenue)).toEqual(expect.any(String))
    expect(await send(secondVenue)).toBeNull()

    const other = prepareJob(JOB_NAMES.barsyFullPull, {
      ...base,
      integrationId: world.integrationId.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a')),
    })
    expect(await send(other)).toEqual(expect.any(String))
    const rows = await world.query<{ n: string }>(
      `select count(*) as n from pgboss.job where name = $1`,
      [JOB_NAMES.barsyFullPull],
    )
    expect(Number(rows[0]?.n)).toBe(3)
  })

  it('a job travels the queue end to end: barsy-connect connects the integration', async () => {
    await world.query(`update restro.integrations set status = 'new' where id = $1`, [
      world.integrationId,
    ])
    const job = prepareJob(JOB_NAMES.barsyConnect, {
      tenantId: world.tenantId,
      integrationId: world.integrationId,
    })
    expect(
      await worker.boss.send(JOB_NAMES.barsyConnect, job.data, { singletonKey: job.singletonKey }),
    ).toEqual(expect.any(String))
    await waitFor('the integration to connect', async () => {
      const [row] = await world.query<{ status: string }>(
        'select status from restro.integrations where id = $1',
        [world.integrationId],
      )
      return row?.status === 'connected' ? row : undefined
    })
    const [run] = await world.query<{ status: string }>(
      `select status from restro.job_runs where integration_id = $1 and kind = 'barsy_connect'`,
      [world.integrationId],
    )
    expect(run?.status).toBe('completed')
  })

  describe('the tick', () => {
    // The pulls the tick queues (its places reads, CF-16, are tested in sync-venues.test.ts).
    const tick = async () => {
      world.enqueued.length = 0
      await world.run(JOB_NAMES.barsySyncTick, {})
      return world.enqueued.filter((job) => job.name !== JOB_NAMES.placesRead)
    }

    beforeEach(async () => {
      // 12:07 in Sofia, after the daily time, with nothing recorded yet: both pulls are due.
      world.clock = new Date('2026-10-10T09:07:20Z')
      await world.query(
        `update restro.integrations set config = config - 'sync' - 'schedule' - 'publish'
         where id = $1`,
        [world.integrationId],
      )
    })

    it('queues the due pulls for every connected integration with a mapped venue and a catalogue root', async () => {
      const queued = await tick()
      expect(queued.map((job) => job.name)).toEqual([
        JOB_NAMES.barsyIncremental,
        JOB_NAMES.barsyFullPull,
      ])
      for (const job of queued) {
        expect(job).toMatchObject({
          data: {
            tenantId: world.tenantId,
            integrationId: world.integrationId,
            venueId: world.venueId,
          },
          singletonKey: `${world.integrationId}:${world.venueId}`,
        })
      }
    })

    it('skips an integration that is not connected, or whose venue has no catalogue root', async () => {
      await world.query(`update restro.integrations set status = 'error' where id = $1`, [
        world.integrationId,
      ])
      expect(await tick()).toEqual([])
      await world.query(`update restro.integrations set status = 'connected' where id = $1`, [
        world.integrationId,
      ])
      await world.query(
        'update restro.barsy_venues set catalogue_root_cat_id = null where integration_id = $1',
        [world.integrationId],
      )
      expect(await tick()).toEqual([])
      await world.query(
        'update restro.barsy_venues set catalogue_root_cat_id = 1091 where integration_id = $1',
        [world.integrationId],
      )
      expect(await tick()).toHaveLength(2)
    })

    it('reads the integrations through tenant scopes only (no owner role): each tenant on its own', async () => {
      // A tenant with no organisation row is invisible to the tick: tenants are listed from the
      // organisation table, then each tenant's rows are read inside its own scope.
      await world.query(`delete from restro.auth_organization where id = $1`, [world.tenantId])
      expect(await tick()).toEqual([])
      await world.query(
        `insert into restro.auth_organization (id, name, slug) values ($1, 'Sync test club', 'sync-queue-test')`,
        [world.tenantId],
      )
      expect(await tick()).toHaveLength(2)
    })
  })
})

describe('buildJobs', () => {
  const configWithoutKeys = {
    seal: null,
    posSync: true,
    send: true,
    barsy: { env: 'test', allowedHostSuffixes: ['.barsyonline.com'], productionHosts: [] },
    sim: { env: 'test', allowHosts: [] },
    assets: { kind: 'local', dir: tmpdir() },
    publish: { kind: 'local', dir: tmpdir() },
  } as unknown as WorkerConfig

  it('without the sealing keys it registers the heartbeat and the publish jobs, and warns once', async () => {
    const warnings: string[] = []
    const log = {
      warn: (message: string) => warnings.push(message),
    } as unknown as Parameters<typeof buildJobs>[1]
    const jobs = await buildJobs(configWithoutKeys, log)
    expect(jobs.map((job) => job.name)).toEqual([
      'worker-heartbeat',
      // The idle order job (#75) needs nothing but the database.
      JOB_NAMES.orderTidyTick,
      // The end of the service day (#84) neither.
      JOB_NAMES.serviceDayTick,
      // The closing hour (#82) needs nothing but the database.
      JOB_NAMES.serviceHoursTick,
      // The song night's clock (#523): the ninety minutes and the night's sweep, database only.
      JOB_NAMES.songNightTick,
      // The song door's automatic stop (#709): the venue's hours, database only.
      JOB_NAMES.songDoorTick,
      // The daily sweep of expired pairing pointers (#873), database only.
      JOB_NAMES.pairingPointerSweep,
      // The hourly sweep of stuck job runs (#821), database only.
      JOB_NAMES.jobRunsSweep,
      // The floor reading (#71) needs no sealing keys: the simulated POS has no credentials.
      JOB_NAMES.floorRead,
      JOB_NAMES.floorReadTick,
      // The Send (#77) needs no sealing keys either.
      JOB_NAMES.orderSend,
      JOB_NAMES.orderSlotSweep,
      // Stock from the POS (#80) runs with the Send.
      JOB_NAMES.stockTick,
      // The connection probe (#79) runs wherever a POS is read or written to.
      JOB_NAMES.connectionProbe,
      JOB_NAMES.connectionTick,
      // The idle check of a quiet connection (D192) probes a POS like the connection probe.
      JOB_NAMES.connectionIdleCheck,
      JOB_NAMES.connectionIdleTick,
      // The pre-opening check (#82) probes a POS like the connection probe.
      JOB_NAMES.preOpeningTick,
      JOB_NAMES.publishMenu,
      JOB_NAMES.publishFiles,
      JOB_NAMES.publishLive,
      // The 07:00 rollover of live.json (S3-08) needs no sealing keys either.
      JOB_NAMES.publishLiveTick,
      JOB_NAMES.assetVariants,
      JOB_NAMES.publishTableTokens,
      JOB_NAMES.publishOrganizationIndex,
      JOB_NAMES.publishBooking,
      // The song queue file (#525) is published from the database alone, like the booking file.
      JOB_NAMES.publishSongQueue,
      // The deleted venues' guest files (#819), from the database and the store alone.
      JOB_NAMES.publishWithdrawTick,
      // The provider notices (#108) need no POS and no sealing key.
      JOB_NAMES.providerNotices,
      JOB_NAMES.walletDomain,
      // The guest emails (#576) run everywhere; without their address they send nothing.
      JOB_NAMES.guestEmail,
    ])
    // One warning per missing setting: the sealing keys, the purge connection (D83), the backup
    // connection (#320), the bill-id key of the table readings (#74), the receipt email's
    // from-address (#186), the guest emails' from-address (#576), the music key, without which the
    // nightly song refresh is not registered (#522), and the team's chat, which a provider's message
    // that belongs to no venue is told to (#1290).
    expect(warnings).toHaveLength(8)
    expect(warnings.some((warning) => warning.includes('TELEGRAM_TEAM_CHAT_ID'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('song-refresh job'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('DATABASE_URL_BACKUP'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('SEAL_PUBLIC_KEY'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('DATABASE_URL_PURGE'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('BILL_ID_KEY'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('RECEIPT_FROM_ADDRESS'))).toBe(true)
    expect(warnings.some((warning) => warning.includes('GUEST_EMAIL_FROM_ADDRESS'))).toBe(true)
    for (const warning of warnings) expect(warning).not.toMatch(/[A-Za-z0-9_-]{40,}/)
  })

  it('with the keys it adds the five sync jobs, the one tick and seal-table-codes to the publish jobs', async () => {
    const world = await import('../src/config').then(async ({ loadConfig }) => {
      const { generateSealKeyPair } = await import('@restro/core/seal-open')
      const pair = generateSealKeyPair()
      return loadConfig({
        DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
        SEAL_PUBLIC_KEY: pair.publicKey,
        SEAL_PRIVATE_KEY: pair.privateKey,
      })
    })
    const jobs = await buildJobs(world, { warn: () => undefined } as never)
    expect(jobs.map((job) => job.name)).toEqual([
      'worker-heartbeat',
      // The idle order job (#75) needs nothing but the database.
      JOB_NAMES.orderTidyTick,
      // The end of the service day (#84) neither.
      JOB_NAMES.serviceDayTick,
      // The closing hour (#82) needs nothing but the database.
      JOB_NAMES.serviceHoursTick,
      // The song night's clock (#523): the ninety minutes and the night's sweep, database only.
      JOB_NAMES.songNightTick,
      // The song door's automatic stop (#709): the venue's hours, database only.
      JOB_NAMES.songDoorTick,
      // The daily sweep of expired pairing pointers (#873), database only.
      JOB_NAMES.pairingPointerSweep,
      // The hourly sweep of stuck job runs (#821), database only.
      JOB_NAMES.jobRunsSweep,
      JOB_NAMES.barsyConnect,
      JOB_NAMES.barsyFullPull,
      JOB_NAMES.barsyIncremental,
      JOB_NAMES.placesRead,
      JOB_NAMES.assetFetch,
      JOB_NAMES.barsySyncTick,
      JOB_NAMES.floorRead,
      JOB_NAMES.floorReadTick,
      // The Send (#77) needs no sealing keys either.
      JOB_NAMES.orderSend,
      JOB_NAMES.orderSlotSweep,
      // Stock from the POS (#80) runs with the Send.
      JOB_NAMES.stockTick,
      JOB_NAMES.connectionProbe,
      JOB_NAMES.connectionTick,
      // The idle check of a quiet connection (D192) probes a POS like the connection probe.
      JOB_NAMES.connectionIdleCheck,
      JOB_NAMES.connectionIdleTick,
      // The pre-opening check (#82) probes a POS like the connection probe.
      JOB_NAMES.preOpeningTick,
      JOB_NAMES.publishMenu,
      JOB_NAMES.publishFiles,
      JOB_NAMES.publishLive,
      JOB_NAMES.publishLiveTick,
      JOB_NAMES.assetVariants,
      JOB_NAMES.publishTableTokens,
      JOB_NAMES.publishOrganizationIndex,
      JOB_NAMES.publishBooking,
      JOB_NAMES.publishSongQueue,
      // The deleted venues' guest files (#819), from the database and the store alone.
      JOB_NAMES.publishWithdrawTick,
      JOB_NAMES.providerNotices,
      JOB_NAMES.walletDomain,
      JOB_NAMES.guestEmail,
      JOB_NAMES.sealTableCodes,
    ])
  })

  it('with the keys and WORKER_POS_SYNC=off it seals table codes but registers no sync job, and warns', async () => {
    const config = await import('../src/config').then(async ({ loadConfig }) => {
      const { generateSealKeyPair } = await import('@restro/core/seal-open')
      const pair = generateSealKeyPair()
      return loadConfig({
        DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
        SEAL_PUBLIC_KEY: pair.publicKey,
        SEAL_PRIVATE_KEY: pair.privateKey,
        WORKER_POS_SYNC: 'off',
      })
    })
    const warnings: string[] = []
    const jobs = await buildJobs(config, {
      warn: (message: string) => warnings.push(message),
    } as never)
    const names = jobs.map((job) => job.name)
    expect(names).toContain(JOB_NAMES.sealTableCodes)
    expect(names).toContain(JOB_NAMES.publishTableTokens)
    expect(names).not.toContain(JOB_NAMES.barsyFullPull)
    expect(names).not.toContain(JOB_NAMES.barsySyncTick)
    // The Send follows the sync unless WORKER_SEND says otherwise (#77).
    expect(names).not.toContain(JOB_NAMES.orderSend)
    expect(warnings.some((warning) => warning.includes('WORKER_POS_SYNC'))).toBe(true)
  })

  it('WORKER_SEND=on registers the Send with the sync off: the end-to-end worker (#77)', async () => {
    const { loadConfig } = await import('../src/config')
    const config = loadConfig({
      DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
      WORKER_POS_SYNC: 'off',
      WORKER_SEND: 'on',
    })
    const names = (await buildJobs(config, { warn: () => undefined } as never)).map(
      (job) => job.name,
    )
    expect(names).toContain(JOB_NAMES.orderSend)
    expect(names).toContain(JOB_NAMES.orderSlotSweep)
    expect(names).toContain(JOB_NAMES.stockTick)
    expect(names).not.toContain(JOB_NAMES.floorRead)
  })

  it('with DATABASE_URL_PURGE it adds the two purge jobs (D83); without it, nothing is ever erased', async () => {
    const { loadConfig } = await import('../src/config')
    const config = loadConfig({
      DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
      DATABASE_URL_PURGE: 'postgres://restro_purge:x@localhost:54329/restro',
    })
    const warnings: string[] = []
    const jobs = await buildJobs(config, {
      warn: (message: string) => warnings.push(message),
    } as never)
    expect(jobs.map((job) => job.name).slice(-2)).toEqual([
      JOB_NAMES.purgeVenue,
      JOB_NAMES.purgeTick,
    ])
    expect(warnings.some((warning) => warning.includes('DATABASE_URL_PURGE'))).toBe(false)
  })

  it('with BILL_ID_KEY it adds the table reading and its tick beside the floor reading (#74)', async () => {
    const { loadConfig } = await import('../src/config')
    const config = loadConfig({
      DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
      BILL_ID_KEY: 'k'.repeat(40),
    })
    const warnings: string[] = []
    const jobs = await buildJobs(config, {
      warn: (message: string) => warnings.push(message),
    } as never)
    const names = jobs.map((job) => job.name)
    expect(
      names.slice(names.indexOf(JOB_NAMES.floorRead), names.indexOf(JOB_NAMES.floorRead) + 4),
    ).toEqual([
      JOB_NAMES.floorRead,
      JOB_NAMES.floorReadTick,
      JOB_NAMES.tableRead,
      JOB_NAMES.tableReadTick,
    ])
    expect(warnings.some((warning) => warning.includes('BILL_ID_KEY'))).toBe(false)
  })
})
