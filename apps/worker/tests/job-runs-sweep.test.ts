// Runs a stopped or hung worker left `running` (#821, T58): Postgres as restro_app and the sweep
// the worker sends at its start and runs every hour. A run past the threshold is failed with the
// note `run_interrupted` and keeps the details it had; a younger one, and a finished one, stay as
// they are; and the job that opened the failed run can no longer overwrite it.

import { tmpdir } from 'node:os'
import { JOB_NAMES } from '@restro/core'
import {
  finishJobRun,
  JOB_RUN_STUCK_AFTER_MS,
  RUN_INTERRUPTED_NOTE,
  startJobRun,
} from '@restro/core/apply'
import { seedAuthority } from '@restro/core/seed-authority'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { WorkerConfig } from '../src/config'
import { buildJobs } from '../src/jobs'
import { jobRunsSweep, sweepStuckJobRuns } from '../src/jobs/job-runs-sweep'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { createWorld, type World } from './world'

allowSlowSetup()

describe('the stuck-run threshold', () => {
  it('runs every hour; the worker also sends it at its start', () => {
    expect(jobRunsSweep.name).toBe(JOB_NAMES.jobRunsSweep)
    expect(jobRunsSweep.schedule).toEqual({ cron: '41 * * * *', tz: 'Europe/Sofia' })
  })

  it('is longer than any job may hold its queue job, so no live run is failed', async () => {
    const config = await import('../src/config').then(async ({ loadConfig }) => {
      const { generateSealKeyPair } = await import('@restro/core/seal-open')
      const pair = generateSealKeyPair()
      return loadConfig({
        DATABASE_URL: 'postgres://restro_app:x@localhost:54329/restro',
        SEAL_PUBLIC_KEY: pair.publicKey,
        SEAL_PRIVATE_KEY: pair.privateKey,
        ASSET_STORE: 'local',
        LOCAL_ASSET_DIR: tmpdir(),
      })
    })
    const jobs = await buildJobs(config as WorkerConfig, { warn: () => undefined } as never)
    const longest = Math.max(...jobs.map((job) => job.options.queue.expireInSeconds ?? 0))
    expect(longest).toBeGreaterThan(0)
    expect(JOB_RUN_STUCK_AFTER_MS).toBeGreaterThan(longest * 1000)
  })
})

describe.skipIf(!hasDatabase)('failing stuck job runs (#821)', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World

  beforeAll(async () => {
    db = await createTestDatabase()
    fake.listen()
  }, SETUP_TIMEOUT_MS)
  afterAll(async () => {
    fake.close()
    await db?.drop()
  })
  beforeEach(async () => {
    fake.reset()
    world = await createWorld(fake, { database: db })
  })
  afterEach(async () => {
    await world.query('delete from restro.auth_organization where id = $1', [world.tenantId])
    await world.close()
  })

  const runOf = async (id: string) => {
    const [row] = await world.query<{
      status: string
      finished_at: Date | null
      details: { venue_id?: string; note_codes?: { code: string }[] } | null
    }>('select status, finished_at, details from restro.job_runs where id = $1', [id])
    return row
  }

  it('fails a run past the threshold, leaves a younger and a finished one, and does it once', async () => {
    const now = new Date()
    const ago = (ms: number) => new Date(now.getTime() - ms)
    const stuck = await startJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), {
      kind: 'floor_read',
      venueId: world.venueId,
      startedAt: ago(JOB_RUN_STUCK_AFTER_MS + 60_000),
    })
    const young = await startJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), {
      kind: 'floor_read',
      startedAt: ago(JOB_RUN_STUCK_AFTER_MS - 60_000),
    })
    const done = await startJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), {
      kind: 'floor_read',
      startedAt: ago(3 * JOB_RUN_STUCK_AFTER_MS),
    })
    await finishJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), done.id, {
      status: 'completed',
    })

    expect(await sweepStuckJobRuns(world.pool, now)).toEqual({ failed: 1, errors: 0 })

    const failed = await runOf(stuck.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.finished_at?.getTime()).toBe(now.getTime())
    // The details it had stay; the note is added beside them.
    expect(failed?.details).toMatchObject({
      venue_id: world.venueId,
      notes: [],
      refused: [],
      note_codes: [{ code: RUN_INTERRUPTED_NOTE }],
    })
    expect((await runOf(young.id))?.status).toBe('running')
    expect((await runOf(done.id))?.status).toBe('completed')

    // The job that opened it cannot write over the failure, and a second sweep finds nothing.
    expect(
      await finishJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), stuck.id, {
        status: 'completed',
      }),
    ).toBeNull()
    expect(await sweepStuckJobRuns(world.pool, now)).toEqual({ failed: 0, errors: 0 })
  })

  it('adds the note to a run with no details and to one that already had notes', async () => {
    const old = new Date(Date.now() - JOB_RUN_STUCK_AFTER_MS - 60_000)
    const bare = await startJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), {
      kind: 'barsy_full_pull',
      startedAt: old,
    })
    const noted = await startJobRun(world.pool, seedAuthority(world.tenantId, 'floor'), {
      kind: 'floor_read',
      startedAt: old,
    })
    await world.query(
      `update restro.job_runs set details = '{"notes":[],"refused":[],"note_codes":[{"code":"floor_paused"}]}' where id = $1`,
      [noted.id],
    )
    await sweepStuckJobRuns(world.pool, new Date())
    expect((await runOf(bare.id))?.details).toEqual({
      notes: [],
      refused: [],
      note_codes: [{ code: RUN_INTERRUPTED_NOTE }],
    })
    expect((await runOf(noted.id))?.details?.note_codes).toEqual([
      { code: 'floor_paused' },
      { code: RUN_INTERRUPTED_NOTE },
    ])
  })
})
