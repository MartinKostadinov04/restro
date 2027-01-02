// The nightly purge when something goes wrong (#1546, D83), on Postgres as the restro_purge role.
// One venue that cannot be erased holds nobody else back, is told to Restro's team by its id and is
// tried again the next night; and files whose rows are gone are found again by the next run,
// wherever the last one stopped. Skipped without a database or the purge role.

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  bookingPath,
  currentPath,
  LocalPublishStore,
  livePath,
  publishPutOptions,
  snapshotPath,
  songQueuePath,
  tableTokenPath,
  venueIndexPath,
} from '@restro/assets'
import { JOB_NAMES, newId, type VenueId } from '@restro/core'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { createPool, type DbPool } from '@restro/db'
import type { Job } from 'pg-boss'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createPurgeJobs,
  purgeMenu,
  purgeTables,
  purgeVenue,
  purgeVersions,
} from '../src/jobs/purge'
import type { WorkerContext } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const hasPurge =
  hasDatabase && (process.env.DATABASE_PURGE_PASSWORD || process.env.DATABASE_URL_PURGE)

const AGO = '2026-01-01T00:00:00Z'
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

describe.skipIf(!hasPurge)('the nightly purge, when something goes wrong', () => {
  let db: TestDatabase
  let pool: DbPool
  let purgePool: DbPool
  let root: string
  let store: LocalPublishStore
  /** Set by a test to make the store refuse to delete. */
  let refuse = false
  const club = newId('tn')
  const otherClub = newId('tn')
  const told: string[] = []
  const lines: string[] = []

  const query = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(text, values)).rows as T[])
  async function insert(table: string, row: Record<string, unknown>) {
    const columns = Object.keys(row)
    await query(
      `insert into restro.${table} (${columns.join(', ')})
       values (${columns.map((_, at) => `$${at + 1}`).join(', ')})`,
      Object.values(row),
    )
  }

  /** A venue with one of every file a venue can have, a version 40 days old among them. */
  async function venue(tenantId: string, name: string) {
    const { id: venueId, publicId } = await prepareVenue(pool, tenantId, {
      name,
      slug: testSlug('purge-night'),
    })
    const { id: menuId } = await prepareMenu(pool, tenantId, venueId)
    const snapshotIds = [newId('sn'), newId('sn')]
    for (const [at, id] of snapshotIds.entries()) {
      await insert('snapshots', {
        id,
        tenant_id: tenantId,
        menu_id: menuId,
        venue_id: venueId,
        version: at + 1,
        hash: 'e'.repeat(64),
        body: {},
        status: 'published',
        reason: 'manual',
        actor: 'system',
        published_at: AGO,
        created_at: AGO,
      })
    }
    const areaId = newId('ar')
    await insert('areas', {
      id: areaId,
      tenant_id: tenantId,
      venue_id: venueId,
      name: 'Hall',
      sort_key: 'a0',
    })
    const tableId = newId('tb')
    const code = `plain-${tableId}`
    await insert('tables', {
      id: tableId,
      tenant_id: tenantId,
      venue_id: venueId,
      area_id: areaId,
      number: '1',
      sort_key: 'a0',
      qr_code_hash: sha256(code),
      qr_code_sealed: 'rs1.sealed',
    })
    const versions = snapshotIds.map((id) => snapshotPath(id))
    const files = [
      venueIndexPath(publicId),
      currentPath(menuId, venueId as VenueId),
      livePath(menuId, venueId as VenueId),
      ...versions,
      tableTokenPath(sha256(code)),
      bookingPath(venueId as VenueId),
      songQueuePath(venueId as VenueId),
    ]
    for (const file of files) await put(file)
    return { tenantId, venueId, menuId, tableId, code, oldVersion: versions[0], files }
  }
  const put = (file: string) =>
    store.put(file, new TextEncoder().encode('{}'), publishPutOptions(file))
  const bin = (venueId: string) =>
    query('update restro.venues set archived_at = $2 where id = $1', [venueId, AGO])
  const exists = async (venueId: string) =>
    (await query('select 1 from restro.venues where id = $1', [venueId])).length === 1
  /** Which of `files` are in the store. */
  async function stored(files: readonly string[]) {
    const there: string[] = []
    for (const file of files) if ((await store.get(file)) !== null) there.push(file)
    return there
  }
  const logOf = (subjectId: string) =>
    query<{ kind: string; counts: Record<string, number> }>(
      'select kind, counts from restro.purge_log where subject_id = $1 order by seq',
      [subjectId],
    )
  /** The deletes of a store that answers, or refuses, as `refuse` says. */
  const aStore = () =>
    Object.assign(Object.create(store) as LocalPublishStore, {
      delete: async (file: string) => {
        if (refuse) throw new Error('AccessDenied')
        await store.delete(file)
      },
    })
  const scoped = () => ({ purgePool, pool, store: aStore() })

  async function runJob(name: string, data: object = {}) {
    const log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void lines.push(line) },
    })
    const job = createPurgeJobs({
      purgeDatabaseUrl: db.purgeUrl ?? '',
      publishStore: aStore(),
      assetStore: { delete: async () => undefined },
      notify: async (text) => void told.push(text),
    }).find((definition) => definition.name === name)
    if (job === undefined) throw new Error(`no job ${name}`)
    const context = { pool, log, now: () => new Date() } as unknown as WorkerContext
    await job.handler([{ id: newId('jb'), name, data } as unknown as Job<object>], context)
  }
  const lastTick = async (tenantId: string) =>
    (
      await query<{ status: string; error_summary: string; counters: Record<string, number> }>(
        `select status, error_summary, counters from restro.job_runs
          where tenant_id = $1 and kind = 'purge_tick' order by created_at desc limit 1`,
        [tenantId],
      )
    )[0]
  /** Nothing can erase the venue `venueId` while `work` runs. */
  async function whileStuck(venueId: string, work: () => Promise<void>) {
    await query(`create function public.stuck() returns trigger language plpgsql
                 as $$ begin raise exception 'this row stays'; end $$`)
    await query(`create trigger stuck before delete on restro.venues
                 for each row when (old.id = '${venueId}') execute function public.stuck()`)
    try {
      await work()
    } finally {
      await query('drop trigger stuck on restro.venues')
      await query('drop function public.stuck()')
    }
  }
  /** Runs `work` with a store that never answers a delete, as a worker killed at the first one. */
  async function killedAtTheFiles(work: (deps: ReturnType<typeof scoped>) => Promise<unknown>) {
    let reached = false
    const stopped = Object.assign(Object.create(store) as LocalPublishStore, {
      delete: () => {
        reached = true
        return new Promise<void>(() => undefined)
      },
    })
    void work({ purgePool, pool, store: stopped })
    await vi.waitFor(() => expect(reached).toBe(true), { timeout: 20_000 })
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    root = await mkdtemp(path.join(tmpdir(), 'restro-purge-night-'))
    store = new LocalPublishStore({ rootDir: root })
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-purge-night', max: 4 })
    purgePool = createPool(db.purgeUrl ?? '', { applicationName: 'restro-worker-purge-nt' })
    for (const tenantId of [club, otherClub]) {
      await prepareTenant(pool, { tenantId, name: 'Night club' })
      await insert('auth_organization', {
        id: tenantId,
        name: 'Night club',
        slug: testSlug('night-club'),
      })
    }
  })
  beforeEach(() => {
    refuse = false
    told.length = 0
    lines.length = 0
  })
  afterAll(async () => {
    await purgePool?.end()
    await pool?.end()
    await db?.drop()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })

  it('goes on past a venue it cannot erase, says which, and tries it again the next night', async () => {
    const stuck = await venue(club, 'Stuck Bar')
    const after = await venue(club, 'After Bar')
    const elsewhere = await venue(otherClub, 'Elsewhere Bar')
    const open = await venue(club, 'Open Bar')
    for (const { venueId } of [stuck, after, elsewhere]) await bin(venueId)

    await whileStuck(stuck.venueId, async () => {
      // The job itself fails, so that it is retried and does not look like a quiet night.
      await expect(runJob(JOB_NAMES.purgeTick)).rejects.toThrow(stuck.venueId)
    })
    expect(await exists(after.venueId)).toBe(false)
    expect(await exists(elsewhere.venueId)).toBe(false)
    expect(await stored([...after.files, ...elsewhere.files])).toEqual([])
    // The venue that could not be erased is whole.
    expect(await exists(stuck.venueId)).toBe(true)
    expect(await stored(stuck.files)).toEqual(stuck.files)

    expect(told).toHaveLength(1)
    expect(told[0]).toContain(stuck.venueId)
    expect(told[0]).toContain('this row stays')
    expect(told[0]).not.toContain(after.venueId)
    expect(lines.filter((line) => line.includes(stuck.venueId))).not.toEqual([])
    expect(await lastTick(club)).toMatchObject({ status: 'failed', counters: { venues: 1 } })
    expect((await lastTick(club))?.error_summary).toContain(stuck.venueId)
    expect(await lastTick(otherClub)).toMatchObject({
      status: 'completed',
      counters: { venues: 1 },
    })

    await runJob(JOB_NAMES.purgeTick)
    expect(await exists(stuck.venueId)).toBe(false)
    expect(await stored(stuck.files)).toEqual([])
    expect(told).toHaveLength(1)
    expect(await lastTick(club)).toMatchObject({ status: 'completed', counters: { venues: 1 } })
    expect(await exists(open.venueId)).toBe(true)
  })

  it('removes the files the next night when it was stopped between the rows and the files', async () => {
    const gone = await venue(club, 'Gone Bar')
    const stays = await venue(club, 'Other Bar')
    await bin(gone.venueId)
    await killedAtTheFiles((deps) => purgeVenue(deps, { tenantId: club, venueId: gone.venueId }))
    expect(await exists(gone.venueId)).toBe(false)
    expect(await stored(gone.files)).toEqual(gone.files)

    await runJob(JOB_NAMES.purgeTick)
    expect(await stored(gone.files)).toEqual([])
    const itsFiles = stays.files.filter((file) => file !== stays.oldVersion)
    expect(await stored(itsFiles)).toEqual(itsFiles)

    // A second run changes nothing: a file put there since would not be taken either.
    const log = await logOf(gone.venueId)
    await put(songQueuePath(gone.venueId as VenueId))
    await runJob(JOB_NAMES.purgeTick)
    expect(await logOf(gone.venueId)).toEqual(log)
    expect(await stored(gone.files)).toEqual([songQueuePath(gone.venueId as VenueId)])
    expect(told).toEqual([])
  })

  it('"Delete permanently" finishes its own files when it is tried again', async () => {
    const gone = await venue(club, 'Impatient Bar')
    await bin(gone.venueId)
    const job = { tenantId: club, venueId: gone.venueId }
    refuse = true
    await expect(runJob(JOB_NAMES.purgeVenue, job)).rejects.toThrow()
    expect(await exists(gone.venueId)).toBe(false)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('AccessDenied')
    expect(told[0]).toContain('still stored')
    expect(told[0]).not.toContain('Nothing of that transaction')

    refuse = false
    await runJob(JOB_NAMES.purgeVenue, job)
    expect(await stored(gone.files)).toEqual([])
    expect(told).toHaveLength(1)
  })

  it('does the same for a binned menu, old versions and deleted tables', async () => {
    const at = await venue(club, 'Kept Bar')
    const { tenantId, venueId, menuId } = at
    const now = new Date()
    await query('update restro.tables set archived_at = $2 where id = $1', [at.tableId, AGO])
    await killedAtTheFiles((deps) => purgeTables(deps, { tenantId, venueId, now }))
    await killedAtTheFiles((deps) => purgeVersions(deps, { tenantId, venueId, menuId, now }))
    await query('update restro.venues set live_menu_id = null where id = $1', [venueId])
    await query('update restro.menus set deleted_at = $2 where id = $1', [menuId, AGO])
    await killedAtTheFiles((deps) => purgeMenu(deps, { tenantId, venueId, menuId }))
    expect(await stored(at.files)).toEqual(at.files)

    await runJob(JOB_NAMES.purgeTick)
    // What is left is the venue's own, and the venue is open.
    expect(await stored(at.files)).toEqual(at.files.filter((file) => /^[vbq]\//.test(file)))
    expect(told).toEqual([])
  })

  it('never deletes the files of a venue whose row is back', async () => {
    const back = await venue(club, 'Back Bar')
    const [row] = await query('select * from restro.venues where id = $1', [back.venueId])
    await bin(back.venueId)
    refuse = true
    await expect(purgeVenue(scoped(), { tenantId: club, venueId: back.venueId })).rejects.toThrow()
    refuse = false
    // A database put back from the copy of the night before.
    await query(
      'insert into restro.venues select * from json_populate_record(null::restro.venues, $1)',
      [JSON.stringify({ ...row, live_menu_id: null })],
    )
    await runJob(JOB_NAMES.purgeTick)
    expect(await stored(back.files)).toEqual(back.files)
  })

  it('removes the file named by a plain code, and writes the code nowhere', async () => {
    const gone = await venue(club, 'Plain Bar')
    await query('update restro.tables set qr_token = $2 where id = $1', [gone.tableId, gone.code])
    await put(tableTokenPath(gone.code))
    await bin(gone.venueId)
    // Refused before the rows are gone: the code is known only from its row.
    refuse = true
    await expect(purgeVenue(scoped(), { tenantId: club, venueId: gone.venueId })).rejects.toThrow()
    expect(await exists(gone.venueId)).toBe(true)
    refuse = false
    await purgeVenue(scoped(), { tenantId: club, venueId: gone.venueId })
    expect(await stored([tableTokenPath(gone.code), ...gone.files])).toEqual([])
    expect(JSON.stringify(await logOf(gone.venueId))).not.toContain(gone.code)
  })
})
