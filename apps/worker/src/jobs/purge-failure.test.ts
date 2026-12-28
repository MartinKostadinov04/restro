// A purge run that fails must reach a person (#521, D83), with no database: the pool is empty, so
// every run throws, and what the test watches is what happens on the way out. The purge belongs to
// no venue, so it can raise no alert row and no bartender could act on one; and a refusal it cannot
// answer — a foreign key no step clears, a row its grant does not reach — aborts the transaction
// and erases nothing, which from the outside looks exactly like nothing being due. So the team's
// chat is told, as it is for a failed database dump (`db-backup.ts`), and the job still fails, so
// pg-boss retries it and `job_runs` keeps the reason.
import type { PublishStore } from '@restro/assets'
import { JOB_NAMES } from '@restro/core'
import type { DbPool } from '@restro/db'
import type { Job } from 'pg-boss'
import { describe, expect, it, vi } from 'vitest'

import { createLogger } from '../logger'
import { createPurgeJobs, type PurgeJobDeps } from './purge'
import type { JobDefinition, WorkerContext } from './types'

const SECRET = 'Sup3r-secret-pw'
const PURGE_URL = `postgres://restro_purge:${SECRET}@db.example.com:5432/restro?sslmode=require`
const NOW = new Date('2026-11-30T04:30:00Z')
const publishStore = {} as PublishStore

/** The pool is empty: the first call on it throws, which is the failure this file is about. */
async function runJobs(notify: PurgeJobDeps['notify']) {
  const lines: string[] = []
  const log = await createLogger({
    level: 'debug',
    pretty: false,
    destination: { write: (line: string) => void lines.push(line) },
  })
  const jobs = createPurgeJobs({
    purgeDatabaseUrl: PURGE_URL,
    publishStore,
    assetStore: { delete: async () => undefined },
    notify,
  })
  const named = (name: string): JobDefinition => {
    const job = jobs.find((definition) => definition.name === name)
    if (job === undefined) throw new Error(`the purge registers no job named ${name}`)
    return job
  }
  const context = { pool: {} as DbPool, log, now: () => NOW } as unknown as WorkerContext
  const run = async (job: JobDefinition) => {
    try {
      await job.handler([{ id: 'jb-1', data: {} } as Job<object>], context)
      return null
    } catch (error) {
      return error as Error
    }
  }
  return { lines, run, purgeOne: named(JOB_NAMES.purgeVenue), tick: named(JOB_NAMES.purgeTick) }
}

describe('a purge run that fails', () => {
  it('tells the team the daily tick failed, and still fails the job', async () => {
    const notify = vi.fn(async (_text: string) => {})
    const { run, tick } = await runJobs(notify)

    const error = await run(tick)

    // The job fails: pg-boss retries it and the reason is in `job_runs`.
    expect(error).not.toBeNull()
    expect(notify).toHaveBeenCalledTimes(1)
    const text = notify.mock.calls[0]?.[0] ?? ''
    expect(text).toContain('The purge (the daily tick) failed')
    expect(text).toContain('Nothing of that transaction was erased')
    // Never the connection string, and never the password in it.
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('db.example.com')
  })

  it("tells the team a venue's own run failed", async () => {
    const notify = vi.fn(async (_text: string) => {})
    const { run, purgeOne } = await runJobs(notify)

    // The payload of this job names no venue, so the run fails before it reaches the database.
    const error = await run(purgeOne)

    expect(error).not.toBeNull()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]?.[0] ?? '').toContain('The purge (a venue) failed')
  })

  it('writes the failure to the log where there is no team chat to tell', async () => {
    const { lines, run, tick } = await runJobs(null)

    const error = await run(tick)

    expect(error).not.toBeNull()
    const said = lines.join('\n')
    expect(said).toContain('the team could not be told the purge failed')
    expect(said).not.toContain(SECRET)
  })

  it('still fails the job when telling the team itself fails', async () => {
    const notify = vi.fn(async (_text: string) => {
      throw new Error('telegram said no')
    })
    const { lines, run, tick } = await runJobs(notify)

    const error = await run(tick)

    // The purge's own error, not the chat's: the chat's is in the log.
    expect(error).not.toBeNull()
    expect(error?.message).not.toContain('telegram said no')
    expect(lines.join('\n')).toContain('the team could not be told the purge failed')
  })
})
