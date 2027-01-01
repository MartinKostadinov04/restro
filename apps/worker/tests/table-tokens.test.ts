// The table QR code files (brief S3-07), against Postgres and the in-memory barsy installation,
// through the real job handlers:
//
//   - `publish-table-tokens` writes `t/<hash>.json` for every active code of a venue (named by
//     the code's hash since #70), with the table's name (the manager's, else barsy's number), and
//     removes the files of retired codes;
//   - it is idempotent: a second run puts nothing;
//   - a full pull that concludes a table deleted takes its code off and queues this job with the
//     code's hash, so the file goes too; a table that is only missing keeps its code.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  LocalPublishStore,
  type PublishPutOptions,
  type PublishStore,
  readTableTokenFile,
} from '@restro/assets'
import { JOB_NAMES, prepareJob } from '@restro/core'
import {
  issueAllTableTokens,
  issueTableToken,
  listVenueTables,
  renameVenueSlug,
  retireTableToken,
  setTableName,
  tableLabel,
} from '@restro/core/apply'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import type { Job } from 'pg-boss'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createPublishJobs } from '../src/jobs/publish'
import type { JobDefinition } from '../src/jobs/types'
import { writeTableTokenFiles } from '../src/publish/table-tokens'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  testSlug,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { createWorld, type World } from './world'

allowSlowSetup()

const DAY = 24 * 60 * 60 * 1000

/** A publish store that remembers what was put and deleted. */
class CountingStore implements PublishStore {
  readonly puts: string[] = []
  readonly deletes: string[] = []
  constructor(readonly inner: LocalPublishStore) {}
  async put(file: string, bytes: Uint8Array, options: PublishPutOptions) {
    this.puts.push(file)
    await this.inner.put(file, bytes, options)
  }
  get(file: string) {
    return this.inner.get(file)
  }
  async delete(file: string) {
    this.deletes.push(file)
    await this.inner.delete(file)
  }
}

describe.skipIf(!hasDatabase)('the table code files', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  let root: string
  let store: CountingStore
  let publishJobs: Map<string, JobDefinition>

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
    root = await mkdtemp(path.join(tmpdir(), 'restro-table-tokens-'))
    store = new CountingStore(new LocalPublishStore({ rootDir: root }))
    publishJobs = new Map(
      createPublishJobs({ publishStore: store, assetStore: { get: async () => null } }).map(
        (job) => [job.name, job],
      ),
    )
  })
  afterEach(async () => {
    await world.query('delete from restro.assets where tenant_id = $1', [world.tenantId])
    await world.query('delete from restro.auth_organization where id = $1', [world.tenantId])
    await world.close()
    await rm(root, { recursive: true, force: true })
  })

  const pull = () =>
    world.run(JOB_NAMES.barsyFullPull, {
      tenantId: world.tenantId,
      integrationId: world.integrationId,
      venueId: world.venueId,
    })
  const tables = () =>
    listVenueTables(world.pool, seedCan('tables.see', world.tenantId, world.venueId))
  const tableJobs = () => world.enqueued.filter((job) => job.name === JOB_NAMES.publishTableTokens)

  /** Runs `publish-table-tokens` through its registered handler, like the queue would. */
  async function runTokenJob(retired: readonly string[] = []) {
    const job = publishJobs.get(JOB_NAMES.publishTableTokens)
    if (!job) throw new Error('the publish-table-tokens job is not registered')
    const data = prepareJob(JOB_NAMES.publishTableTokens, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      retired: [...retired],
    }).data
    await job.handler(
      [
        { id: 'j', name: job.name, data, signal: new AbortController().signal },
      ] as unknown as Job<object>[],
      world.context,
    )
  }

  it('is registered one run per key, with the other publish jobs (#308)', () => {
    const job = publishJobs.get(JOB_NAMES.publishTableTokens)
    expect(job?.options.policy).toBe('short')
    expect(job?.options.work).toMatchObject({ groupConcurrency: 1 })
  })

  it('writes a file per active code with the right name, repeats without writing, and follows a rename', async () => {
    await pull()
    const listed = await tables()
    expect(listed.length).toBe(fake.places.length)
    expect(
      await issueAllTableTokens(
        world.pool,
        seedAuthority(world.tenantId),
        world.venueId,
        world.publicKeyText,
      ),
    ).toMatchObject({ ok: true })
    await runTokenJob()
    const coded = (await tables()).filter((table) => table.codeHash !== null)
    expect(coded.length).toBeGreaterThan(0)
    expect(store.puts).toHaveLength(coded.length)
    for (const table of coded) {
      expect(await readTableTokenFile(store, table.codeHash as string)).toMatchObject({
        venue_public_id: world.venuePublicId,
        venue_slug: world.venueSlug,
        organization_slug: expect.stringMatching(/^sync-/),
        table_label: tableLabel(table),
      })
    }

    // The same job again finds everything in place.
    store.puts.length = 0
    await runTokenJob()
    expect(store.puts).toEqual([])
    expect(
      await writeTableTokenFiles(
        { pool: world.pool, store },
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          retired: [],
        },
      ),
    ).toMatchObject({ status: 'done', written: 0, unchanged: coded.length, removed: 0 })

    // A manager's name replaces barsy's number on the guest page, and only that file changes.
    const first = coded[0]
    if (!first) throw new Error('no coded table')
    await setTableName(world.pool, seedAuthority(world.tenantId), first.id, 'VIP 3')
    await runTokenJob()
    expect(store.puts).toEqual([`t/${first.codeHash}.json`])
    expect(await readTableTokenFile(store, first.codeHash as string)).toMatchObject({
      table_label: 'VIP 3',
    })
  })

  it('writes every file again, with the new slug and the same public code, after a venue rename', async () => {
    await pull()
    await issueAllTableTokens(
      world.pool,
      seedAuthority(world.tenantId),
      world.venueId,
      world.publicKeyText,
    )
    await runTokenJob()
    const coded = (await tables()).filter((table) => table.codeHash !== null)
    expect(coded.length).toBeGreaterThan(0)

    const renamed = testSlug('renamed-club')
    await renameVenueSlug(world.pool, seedAuthority(world.tenantId), world.venueId, renamed)
    store.puts.length = 0
    await runTokenJob()
    expect(store.puts.sort()).toEqual(coded.map((table) => `t/${table.codeHash}.json`).sort())
    for (const table of coded) {
      expect(await readTableTokenFile(store, table.codeHash as string)).toMatchObject({
        venue_public_id: world.venuePublicId,
        venue_slug: renamed,
      })
    }
  })

  it('removes the files of retired codes: a turned-off table and a table given a new code', async () => {
    await pull()
    await issueAllTableTokens(
      world.pool,
      seedAuthority(world.tenantId),
      world.venueId,
      world.publicKeyText,
    )
    await runTokenJob()
    const [a, b] = (await tables()).filter((table) => table.codeHash !== null)
    if (!a || !b) throw new Error('need two coded tables')

    const off = await retireTableToken(world.pool, seedAuthority(world.tenantId), a.id)
    // A new code for b: its old one off, then a fresh one (what a re-issue does, in one step).
    const bOff = await retireTableToken(world.pool, seedAuthority(world.tenantId), b.id)
    const renewed = await issueTableToken(
      world.pool,
      seedAuthority(world.tenantId),
      b.id,
      world.publicKeyText,
    )
    if (!off.ok || !bOff.ok || !renewed.ok) throw new Error('the writers refused')
    await runTokenJob([...off.retired, ...bOff.retired])

    expect(await readTableTokenFile(store, a.codeHash as string)).toBeNull()
    expect(await readTableTokenFile(store, b.codeHash as string)).toBeNull()
    expect(await readTableTokenFile(store, renewed.table.codeHash as string)).toMatchObject({
      venue_public_id: world.venuePublicId,
      venue_slug: world.venueSlug,
    })
    expect(store.deletes.sort()).toEqual([`t/${a.codeHash}.json`, `t/${b.codeHash}.json`].sort())
    // Again: the files are gone already, and nothing fails.
    await runTokenJob(off.retired)
  })

  it('never removes the file of a code that is active, whatever the job names', async () => {
    await pull()
    await issueAllTableTokens(
      world.pool,
      seedAuthority(world.tenantId),
      world.venueId,
      world.publicKeyText,
    )
    await runTokenJob()
    const active = (await tables()).find((table) => table.codeHash !== null)
    if (!active) throw new Error('no coded table')
    await runTokenJob([active.codeHash as string])
    expect(await readTableTokenFile(store, active.codeHash as string)).not.toBeNull()
  })

  it('does nothing for a venue the tenant does not have', async () => {
    expect(
      await writeTableTokenFiles(
        { pool: world.pool, store },
        {
          tenantId: world.tenantId,
          venueId: 'vn_0000000000000000000000',
          retired: ['fake_table_code_000001'],
        },
      ),
    ).toEqual({ status: 'unknown_venue' })
    expect(store.deletes).toEqual([])
  })

  describe('a full pull that finds a table gone', () => {
    it('keeps the code of a missing table, retires the code of a deleted one and queues the job with its hash', async () => {
      await pull()
      await issueAllTableTokens(
        world.pool,
        seedAuthority(world.tenantId),
        world.venueId,
        world.publicKeyText,
      )
      await runTokenJob()
      const before = await tables()
      const gone = before.find((table) => table.codeHash !== null)
      if (!gone) throw new Error('no coded table')
      const goneToken = gone.codeHash as string
      // barsy stops listing that table (its place_id is the one we mapped it from).
      const [row] = await world.query<{ place_id: string }>(
        'select place_id from restro.places where table_id = $1',
        [gone.id],
      )
      fake.places = fake.places.filter((place) => String(place.place_id) !== row?.place_id)

      world.enqueued.length = 0
      await pull()
      // Missing: the table stays, with its code; only the place knows it was not listed.
      const missing = (await tables()).find((table) => table.id === gone.id)
      expect(missing).toMatchObject({ codeHash: goneToken })
      expect(
        await world.query<{ state: string }>(
          'select state from restro.places where table_id = $1',
          [gone.id],
        ),
      ).toEqual([{ state: 'missing' }])
      expect(tableJobs()).toEqual([])

      world.clock = new Date(Date.now() + 8 * DAY)
      await pull()
      expect((await tables()).find((table) => table.id === gone.id)).toBeUndefined()
      const [stored] = await world.query<{
        state: string
        qr_code_hash: string | null
        archived: boolean
      }>(
        `select p.state, t.qr_code_hash, t.archived_at is not null as archived
         from restro.places p join restro.tables t on t.id = p.table_id
         where t.id = $1`,
        [gone.id],
      )
      // The code stays on the archived row, for the purge's tombstone (D83); its file is gone.
      expect(stored).toEqual({ state: 'deleted', qr_code_hash: goneToken, archived: true })

      // The sync queued the job for the venue, naming the code's file.
      expect(tableJobs()).toHaveLength(1)
      const queued = tableJobs()[0]
      expect(queued?.data).toEqual({
        tenantId: world.tenantId,
        venueId: world.venueId,
        retired: [goneToken],
      })
      expect(queued?.singletonKey).toMatch(new RegExp(`^${world.venueId}:[0-9a-f]{16}$`))

      // Running it takes the file out of the store, and the guest page can no longer find the table.
      expect(await readTableTokenFile(store, goneToken)).not.toBeNull()
      await runTokenJob([goneToken])
      expect(await readTableTokenFile(store, goneToken)).toBeNull()
    })

    it('queues the job when barsy renames a table, so the guest page follows (unless it has its own name)', async () => {
      await pull()
      await issueAllTableTokens(
        world.pool,
        seedAuthority(world.tenantId),
        world.venueId,
        world.publicKeyText,
      )
      await runTokenJob()
      const coded = (await tables()).filter((table) => table.codeHash !== null)
      const target = coded[0]
      if (!target) throw new Error('no coded table')
      const [row] = await world.query<{ place_id: string }>(
        'select place_id from restro.places where table_id = $1',
        [target.id],
      )
      fake.places = fake.places.map((place) =>
        String(place.place_id) === row?.place_id ? { ...place, place_num: 'Renamed 1' } : place,
      )
      world.enqueued.length = 0
      await pull()
      expect(tableJobs()).toHaveLength(1)
      expect(tableJobs()[0]?.data).toMatchObject({ retired: [] })
      await runTokenJob()
      expect(await readTableTokenFile(store, target.codeHash as string)).toMatchObject({
        table_label: 'Renamed 1',
      })
    })

    it('queues nothing when no table changed', async () => {
      await pull()
      await issueAllTableTokens(
        world.pool,
        seedAuthority(world.tenantId),
        world.venueId,
        world.publicKeyText,
      )
      world.enqueued.length = 0
      await pull()
      expect(tableJobs()).toEqual([])
    })
  })
})
