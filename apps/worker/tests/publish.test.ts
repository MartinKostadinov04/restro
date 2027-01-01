// The publish jobs and the photo variants (brief S3-01b): Postgres as restro_app, a local publish
// store in a temporary folder, the jobs' real handlers, and (for merging) the real queue.
//
//   - publish-menu writes the snapshot file and current.json; unchanged writes nothing new;
//   - a rollback moves current.json back (publish-files), and the files are repairable;
//   - an automatic publish that hides a lot goes live and raises one alert (D191: V11 holds
//     nothing any more); a refused one (V10) is recorded, not retried;
//   - two automatic publishes inside the merge window are one publish (one waiting job per key);
//   - asset-variants: widths, aspect ratio, no metadata, a small original, idempotence, the backfill.

import { createHash } from 'node:crypto'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  bookingPath,
  currentPath,
  inspectImage,
  LocalPublishStore,
  livePath,
  organizationIndexPath,
  type PublishPutOptions,
  type PublishStore,
  publishPutOptions as publishPutOptionsFor,
  readVenueIndex,
  snapshotPath,
  songQueuePath,
  variantPath,
  venueIndexBytes,
  venueIndexPath,
} from '@restro/assets'
import {
  type AssetId,
  type ChangeSet,
  JOB_NAMES,
  type NodeId,
  newId,
  prepareJob,
  type SnapshotId,
  serviceDate,
  serviceEditionLayer,
  type VenueId,
} from '@restro/core'
import {
  apply,
  createAsset,
  loadCurrentSnapshot,
  renameVenueSlug,
  rollbackTo,
  setAssetVariants,
} from '@restro/core/apply'
import { prepareMenu, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import type { Job } from 'pg-boss'
import sharp, { type WriteableMetadata } from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { WorkerConfig } from '../src/config'
import { createPublishJobs } from '../src/jobs/publish'
import type { JobDefinition } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { VenueCodeTakenError } from '../src/publish/files'
import { type LiveAsks, queueLiveRollovers, REASSERT_AFTER_MS } from '../src/publish/rollover'
import { assetsWithoutVariants, renderVariant, runAssetVariants } from '../src/publish/variants'
import { backfillExitCode, backfillOptions, backfillVariants } from '../src/variants/backfill'
import { startWorker, type Worker } from '../src/worker'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  testSlug,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { openCardForm } from './open-card-form'
import { createWorld, type World } from './world'

allowSlowSetup()

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A real image of the given size (sharp makes it: never a photo from barsy). */
async function makeImage(
  width: number,
  height: number,
  kind: 'png' | 'jpeg' = 'png',
  metadata: WriteableMetadata = {},
): Promise<Uint8Array> {
  const image = sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 80, b: 40 } },
  })
  const withMeta = Object.keys(metadata).length > 0 ? image.withMetadata(metadata) : image
  return kind === 'png' ? withMeta.png().toBuffer() : withMeta.jpeg().toBuffer()
}

/** A publish store that remembers what was put, so a test can say "nothing new was written". */
class CountingStore implements PublishStore {
  readonly puts: string[] = []
  constructor(readonly inner: LocalPublishStore) {}
  async put(file: string, bytes: Uint8Array, options: PublishPutOptions) {
    this.puts.push(file)
    await this.inner.put(file, bytes, options)
  }
  get(file: string) {
    return this.inner.get(file)
  }
  delete(file: string) {
    return this.inner.delete(file)
  }
}

describe.skipIf(!hasDatabase)('the publish jobs and photo variants', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  /** The slug and the public code of the venue `createWorld` provisions. */
  let slug: string
  let publicId: string
  let root: string
  let store: CountingStore
  let jobs: Map<string, JobDefinition>

  // New ids for every test: node ids are unique across the whole database.
  let section: NodeId
  let items: NodeId[]

  const changeSet = (ops: unknown[]): ChangeSet =>
    ({
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'user:us_test',
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
  async function change(ops: unknown[]) {
    const result = await apply(
      world.pool,
      world.tenantId,
      changeSet(ops),
      seedAuthority(world.tenantId),
    )
    expect(result.rejected).toEqual([])
  }

  const scope = () => ({ menuId: world.menuId as NodeId, venueId: world.venueId as VenueId })
  const publishPayload = (reason: 'manual' | 'auto_sync' = 'manual') =>
    prepareJob(JOB_NAMES.publishMenu, {
      tenantId: world.tenantId,
      menuId: world.menuId,
      venueId: world.venueId,
      reason,
      actor: reason === 'manual' ? 'user:us_test' : 'system',
    }).data
  const scopePayload = () => ({
    tenantId: world.tenantId,
    menuId: world.menuId,
    venueId: world.venueId,
  })

  /** Runs a publish job's real handler. */
  async function runJob(name: string, data: object) {
    const job = jobs.get(name)
    if (!job) throw new Error(`no job ${name}`)
    const item = {
      id: newId('jb'),
      name,
      data,
      signal: new AbortController().signal,
      retryCount: 0,
    } as unknown as Job<object>
    await job.handler([item], world.context)
  }

  const runsOf = (kind: string) =>
    world.query<{
      status: string
      counters: Record<string, number>
      error_summary: string | null
      details: { notes: string[] } | null
      integration_id: string | null
    }>(
      `select status, counters, error_summary, details, integration_id from restro.job_runs
       where tenant_id = $1 and kind = $2 order by created_at`,
      [world.tenantId, kind],
    )
  const lastRun = async (kind: string) => {
    const row = (await runsOf(kind)).at(-1)
    if (!row) throw new Error(`no ${kind} run`)
    return row
  }
  /** The path of the organisation's index (D84), written after every publish. */
  const organizationIndex = async () => {
    const [organization] = await world.query<{ slug: string }>(
      'select slug from restro.auth_organization where id = $1',
      [world.tenantId],
    )
    return organizationIndexPath(organization?.slug ?? '')
  }
  const readJson = async (file: string) => {
    const bytes = await store.get(file)
    return bytes === null ? null : (JSON.parse(new TextDecoder().decode(bytes)) as unknown)
  }
  /** The venue's open menu-change alerts (D191). */
  const menuAlerts = () =>
    world.query<{ details: Record<string, unknown> }>(
      `select details from restro.alerts
       where venue_id = $1 and kind = 'menu_changed_a_lot' and done_at is null order by raised_at`,
      [world.venueId],
    )
  const snapshotRows = () =>
    world.query<{ id: string; version: number; status: string; reason: string }>(
      `select id, version, status, reason from restro.snapshots
       where tenant_id = $1 and menu_id = $2 order by version`,
      [world.tenantId, world.menuId],
    )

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
    root = await mkdtemp(path.join(tmpdir(), 'restro-worker-publish-'))
    store = new CountingStore(new LocalPublishStore({ rootDir: root }))
    world = await createWorld(fake, { database: db })
    slug = world.venueSlug
    publicId = world.venuePublicId
    section = newId('nd')
    items = Array.from({ length: 5 }, () => newId('nd'))
    jobs = new Map(
      createPublishJobs({
        publishStore: store,
        assetStore: { get: async (key) => world.stored.get(key) ?? null },
      }).map((job) => [job.name, job]),
    )
    await change([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: world.menuId },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
      ...items.flatMap((id, index) => [
        { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
        manual(id, 'name', { bg_BG: `Напитка ${index}`, en_US: `Drink ${index}` }),
        manual(id, 'price', eur(500 + index * 100)),
        manual(id, 'allergens', []),
        { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
      ]),
    ])
  })
  afterEach(async () => {
    // The backfill walks every organisation of the database: leave nothing of this test behind.
    await world.query('delete from restro.assets where tenant_id = $1', [world.tenantId])
    await world.query('delete from restro.auth_organization where id = $1', [world.tenantId])
    await world.close()
    await rm(root, { recursive: true, force: true })
  })

  describe('publish-menu', () => {
    it('publishes, writes the snapshot file and current.json, and records the run', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())

      const current = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )
      expect(current).toMatchObject({ version: 1, status: 'published' })
      const snapshotFile = snapshotPath(current?.id as SnapshotId)
      // The file is the stored body; the pointer file names it.
      expect(await readJson(snapshotFile)).toEqual(JSON.parse(JSON.stringify(current?.body)))
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toEqual({
        snapshot_id: current?.id,
        version: 1,
        hash: current?.hash,
      })
      // live.json is made for this snapshot too.
      expect(await readJson(livePath(scope().menuId, scope().venueId))).toEqual({
        version: 1,
        items: {},
      })
      expect(store.puts.sort()).toEqual(
        [
          snapshotFile,
          currentPath(scope().menuId, scope().venueId),
          livePath(scope().menuId, scope().venueId),
          venueIndexPath(publicId),
          await organizationIndex(),
          // The venue's booking file (#577), refreshed after every publish.
          bookingPath(scope().venueId),
          // And its song queue file (#1111), which is how a restored venue gets it back.
          songQueuePath(scope().venueId),
        ].sort(),
      )

      const run = await lastRun('publish_menu')
      // The run's text is its notes (the column is called error_summary for failed runs).
      expect(run).toMatchObject({
        status: 'completed',
        error_summary: 'published version 1',
        integration_id: null,
      })
      expect(run.counters).toMatchObject({ snapshot_version: 1, published: 1, files_written: 3 })
      expect(run.details?.notes).toEqual(['published version 1'])
    })

    it('checks the card forms open at a price the publish changed (#1479)', async () => {
      // An item of the POS with a choice made in Restro: the choice's price is new once published.
      await world.run(JOB_NAMES.barsyFullPull, {
        tenantId: world.tenantId,
        integrationId: world.integrationId,
        venueId: world.venueId,
      })
      const [item] = await world.query<{ id: NodeId; minor: number }>(
        `select l.node_id as id, (v.value->>'amount_minor')::int as minor
           from restro.source_links l
           join restro.field_values v on v.node_id = l.node_id and v.field_key = 'price'
          where l.integration_id = $1 and l.external_type = 'article' and l.external_id = '11'`,
        [world.integrationId],
      )
      if (item === undefined) throw new Error('the POS item was not read')
      const [group, option] = [newId('nd'), newId('nd')]
      await change([
        {
          op: 'createNode',
          id: group,
          nodeType: 'modifier_group',
          parent: { id: item.id },
          status: 'active',
          sortKey: 'end',
        },
        manual(group, 'name', { bg_BG: 'Добавка', en_US: 'Extra' }),
        manual(group, 'min', 0),
        manual(group, 'max', 1),
        {
          op: 'createNode',
          id: option,
          nodeType: 'option',
          parent: { id: group },
          status: 'active',
          sortKey: 'end',
        },
        manual(option, 'name', { bg_BG: 'Лимон', en_US: 'Lemon' }),
        manual(option, 'price_delta', eur(100)),
      ])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      const paymentId = await openCardForm(world, {
        itemId: item.id,
        optionIds: [option],
        unitMinor: item.minor + 100,
      })
      const checks = () => world.enqueued.filter((job) => job.name === JOB_NAMES.paymentCheck)
      await change([manual(option, 'name', { bg_BG: 'Лайм', en_US: 'Lime' })])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(checks()).toEqual([])

      await change([manual(option, 'price_delta', eur(150))])
      expect(checks()).toEqual([])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(checks()).toMatchObject([
        { data: { tenantId: world.tenantId, venueId: world.venueId, paymentId } },
      ])
    })

    it('republishing an unchanged menu writes nothing new', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      store.puts.length = 0
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))
      expect(store.puts).toEqual([])
      expect(await snapshotRows()).toHaveLength(1)
      const run = await lastRun('publish_menu')
      expect(run).toMatchObject({ status: 'completed' })
      expect(run.counters).toMatchObject({ published: 0, unchanged: 1, files_written: 0 })
    })

    it('a changed price is version 2 with its own immutable file; version 1 stays', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      const v1 = (
        await loadCurrentSnapshot(
          world.pool,
          seedCan('publish.see', world.tenantId, scope().venueId),
          scope().menuId,
        )
      )?.id
      await change([manual(items[0] as string, 'price', eur(777))])
      store.puts.length = 0
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))
      const v2 = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )
      expect(v2?.version).toBe(2)
      expect(store.puts.sort()).toEqual(
        [
          snapshotPath(v2?.id as SnapshotId),
          currentPath(scope().menuId, scope().venueId),
          livePath(scope().menuId, scope().venueId),
        ].sort(),
      )
      expect(await store.get(snapshotPath(v1 as SnapshotId))).not.toBeNull()
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        snapshot_id: v2?.id,
        version: 2,
      })
    })

    // D191 (Martin 12-05, his explicit yes under D67): this asserted that V11 held an automatic
    // publish hiding 3 of 5 items and wrote no files. It goes live now; under 5 items gone it is not
    // even a big change, so nobody is told.
    it('D191: an automatic publish that hides 3 of 5 items goes live and writes its files', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      await change(items.slice(0, 3).map((id) => manual(id, 'visible', false)))
      store.puts.length = 0
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))

      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        version: 2,
      })
      expect(store.puts.length).toBeGreaterThan(0)
      const rows = await snapshotRows()
      expect(rows.map((row) => [row.version, row.status])).toEqual([
        [1, 'published'],
        [2, 'published'],
      ])
      const run = await lastRun('publish_menu')
      expect(run.status).toBe('completed')
      expect(run.counters).toMatchObject({ published: 1, snapshot_version: 2 })
      expect(run.counters).not.toHaveProperty('held')
      expect(await menuAlerts()).toEqual([])
    })

    it('D191: an automatic publish that hides 40% of 13 items goes live and raises the alert; a second big change raises a second', async () => {
      const more = Array.from({ length: 8 }, () => newId('nd'))
      await change(
        more.flatMap((id, index) => [
          { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
          manual(id, 'name', { bg_BG: `Още ${index}`, en_US: `More ${index}` }),
          manual(id, 'price', eur(700 + index)),
          manual(id, 'allergens', []),
          { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
        ]),
      )
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      // Five of the thirteen hidden at once (38%), then one more.
      await change(more.slice(0, 5).map((id) => manual(id, 'visible', false)))
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))

      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        version: 2,
      })
      const run = await lastRun('publish_menu')
      expect(run.counters).toMatchObject({ published: 1, snapshot_version: 2 })
      expect(run.details?.notes).toContain(
        'the menu changed a lot: 5 of 13 items gone, 0 new; alert raised',
      )
      const alerts = await menuAlerts()
      expect(alerts).toHaveLength(1)
      expect(alerts[0]?.details).toMatchObject({ hidden: 5, added: 0, raisedBy: 'publish' })

      // The next automatic publish the same night hides 5 of 8: another change no read announced,
      // so it is told too, with its own counts, while the first alert is still open (D191 point 3).
      await change(more.slice(5, 8).map((id) => manual(id, 'visible', false)))
      await change(items.slice(0, 2).map((id) => manual(id, 'visible', false)))
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))
      const second = await lastRun('publish_menu')
      expect(second.counters).toMatchObject({ snapshot_version: 3 })
      expect(second.details?.notes).toContain(
        'the menu changed a lot: 5 of 8 items gone, 0 new; alert raised',
      )
      expect((await menuAlerts()).map((alert) => alert.details)).toMatchObject([
        { hidden: 5, added: 0 },
        { hidden: 5, added: 0 },
      ])
    })

    it('a refused publish (V10) is recorded as failed and is not retried', async () => {
      const venue = await prepareVenue(world.pool, world.tenantId, {
        name: 'Empty',
        slug: testSlug('empty-venue'),
      })
      const menu = await prepareMenu(world.pool, world.tenantId, venue.id)
      await runJob(JOB_NAMES.publishMenu, {
        tenantId: world.tenantId,
        menuId: menu.id,
        venueId: venue.id,
        reason: 'manual',
        actor: 'user:us_test',
      })
      const run = await lastRun('publish_menu')
      expect(run.status).toBe('failed')
      expect(run.details?.notes).toEqual(['publish refused: no_visible_items (V10)'])
      expect(store.puts).toEqual([])
    })

    it('rejects a payload that is not a publish', async () => {
      await expect(runJob(JOB_NAMES.publishMenu, { tenantId: world.tenantId })).rejects.toThrow(
        /invalid payload/,
      )
    })
  })

  describe('publish-files', () => {
    it('after a rollback, current.json points back at the restored snapshot', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      const v1 = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )
      await change([manual(items[1] as string, 'price', eur(888))])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        version: 2,
      })

      await rollbackTo(world.pool, seedAuthority(world.tenantId), {
        ...scope(),
        snapshotId: v1?.id as SnapshotId,
        actor: 'user:us_test',
      })
      // The database moved; the file has not yet.
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        version: 2,
      })
      store.puts.length = 0
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toEqual({
        snapshot_id: v1?.id,
        version: 1,
        hash: v1?.hash,
      })
      // Snapshot files never change: only the pointer (and the overlay made for it) was written.
      expect(store.puts.sort()).toEqual(
        [
          currentPath(scope().menuId, scope().venueId),
          livePath(scope().menuId, scope().venueId),
        ].sort(),
      )
      expect((await lastRun('publish_files')).status).toBe('completed')
    })

    it('repairs a missing snapshot file and a missing pointer, and is a no-op when all is there', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      const current = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )

      store.puts.length = 0
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(store.puts).toEqual([])

      await unlink(path.join(root, ...snapshotPath(current?.id as SnapshotId).split('/')))
      await unlink(path.join(root, ...currentPath(scope().menuId, scope().venueId).split('/')))
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(await readJson(snapshotPath(current?.id as SnapshotId))).toEqual(
        JSON.parse(JSON.stringify(current?.body)),
      )
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        snapshot_id: current?.id,
      })
    })

    it('writes the venue index {venue_id, menu_id, slug} under the public code with the first publish, and repairs it', async () => {
      expect(await readVenueIndex(store, publicId)).toBeNull()
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(venueIndexPath(publicId)).toBe(`v/${publicId}.json`)
      expect(await readJson(venueIndexPath(publicId))).toEqual({
        venue_id: world.venueId,
        menu_id: world.menuId,
        slug,
        organization: expect.stringMatching(/^sync-/),
      })
      // Nothing is filed under the slug.
      expect(store.puts.filter((file) => file.startsWith('v/'))).toEqual([venueIndexPath(publicId)])

      store.puts.length = 0
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(store.puts).toEqual([])

      await unlink(path.join(root, ...venueIndexPath(publicId).split('/')))
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(store.puts).toEqual([venueIndexPath(publicId)])
      expect(await readVenueIndex(store, publicId)).toEqual({
        venue_id: world.venueId,
        menu_id: world.menuId,
        slug,
        organization: expect.stringMatching(/^sync-/),
      })
    })

    it('writes the index again, at the same path, when the slug changed (a rename)', async () => {
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      store.puts.length = 0

      const renamed = testSlug('renamed-club')
      const result = await renameVenueSlug(
        world.pool,
        seedAuthority(world.tenantId),
        world.venueId,
        renamed,
      )
      expect(result).toMatchObject({ slug: renamed, publicId, changed: true })

      await runJob(JOB_NAMES.publishFiles, scopePayload())
      // Only the indexes are written (the organisation's gains the old name): the snapshot and
      // the pointer are as they were.
      expect(store.puts).toEqual([venueIndexPath(publicId), await organizationIndex()])
      expect(await readVenueIndex(store, publicId)).toEqual({
        venue_id: world.venueId,
        menu_id: world.menuId,
        slug: renamed,
        organization: expect.stringMatching(/^sync-/),
      })

      // And again: nothing left to write.
      store.puts.length = 0
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(store.puts).toEqual([])
    })

    it('fails loudly, and never overwrites, when v/<code>.json names another venue', async () => {
      const other = { venue_id: newId('vn'), menu_id: newId('nd'), slug: 'someone-else' }
      await store.inner.put(
        venueIndexPath(publicId),
        venueIndexBytes(other),
        publishPutOptionsFor(venueIndexPath(publicId)),
      )
      store.puts.length = 0
      // The job throws a typed error (pg-boss marks it failed) ...
      await expect(runJob(JOB_NAMES.publishMenu, publishPayload())).rejects.toBeInstanceOf(
        VenueCodeTakenError,
      )
      // ... the file of the other venue is untouched ...
      expect(store.puts).not.toContain(venueIndexPath(publicId))
      expect(await readVenueIndex(store, publicId)).toEqual(other)
      // ... the run is recorded as failed, with the reason ...
      const run = await lastRun('publish_menu')
      expect(run.status).toBe('failed')
      expect(run.error_summary).toContain(`public code ${publicId} belongs to another venue`)
      // ... and the pointer had moved already: the database index (not this guard) is what keeps
      // the case from happening, so the guard fails the job instead of undoing the publish.
      expect(
        await loadCurrentSnapshot(
          world.pool,
          seedCan('publish.see', world.tenantId, scope().venueId),
          scope().menuId,
        ),
      ).toMatchObject({
        version: 1,
      })

      // The repair job fails the same way until the file is fixed.
      await expect(runJob(JOB_NAMES.publishFiles, scopePayload())).rejects.toBeInstanceOf(
        VenueCodeTakenError,
      )
      expect((await lastRun('publish_files')).status).toBe('failed')
      expect(await readVenueIndex(store, publicId)).toEqual(other)
    })

    it('replaces a venue index file that cannot be read', async () => {
      await store.inner.put(
        venueIndexPath(publicId),
        new TextEncoder().encode('{broken'),
        publishPutOptionsFor(venueIndexPath(publicId)),
      )
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(await readVenueIndex(store, publicId)).toEqual({
        venue_id: world.venueId,
        menu_id: world.menuId,
        slug,
        organization: expect.stringMatching(/^sync-/),
      })
    })

    it('replaces an index file of the older shape (no slug)', async () => {
      await store.inner.put(
        venueIndexPath(publicId),
        new TextEncoder().encode(
          JSON.stringify({ venue_id: world.venueId, menu_id: world.menuId }),
        ),
        publishPutOptionsFor(venueIndexPath(publicId)),
      )
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(await readVenueIndex(store, publicId)).toEqual({
        venue_id: world.venueId,
        menu_id: world.menuId,
        slug,
        organization: expect.stringMatching(/^sync-/),
      })
    })

    it('has nothing to write before the first publish, but the organisation’s (empty) index', async () => {
      await runJob(JOB_NAMES.publishFiles, scopePayload())
      expect(store.puts).toEqual([await organizationIndex()])
      expect((await lastRun('publish_files')).details?.notes).toEqual([
        'nothing is published for this menu yet',
      ])
    })
  })

  describe('publish-live', () => {
    it('writes the sold-out overlay of the current snapshot, and nothing before a publish', async () => {
      await runJob(JOB_NAMES.publishLive, scopePayload())
      expect(store.puts).toEqual([])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(await readJson(livePath(scope().menuId, scope().venueId))).toEqual({
        version: 1,
        items: {},
      })
    })

    // --- sold out tonight (brief S3-08): the mark reaches guests through live.json alone -----
    // The world's venue reads its menu from a POS, where the owner's switch is gone (D124 §6,
    // #80): the marks here are the switch's change set, written through apply() directly.
    const livePathOfMenu = () => livePath(scope().menuId, scope().venueId)
    const mark = async (itemIds: string[], soldOut: boolean) => {
      const layer = serviceEditionLayer(serviceDate(world.clock, 'Europe/Sofia', '07:00'))
      const result = await apply(
        world.pool,
        world.tenantId,
        changeSet(
          itemIds.map((id) =>
            soldOut
              ? {
                  op: 'setField',
                  node: { id },
                  fieldKey: 'for_sale',
                  layer,
                  scope: 'master',
                  value: false,
                }
              : { op: 'clearField', node: { id }, fieldKey: 'for_sale', layer, scope: 'master' },
          ),
        ),
        seedAuthority(world.tenantId),
      )
      expect(result.rejected).toEqual([])
    }
    // Friday 23:00 in Sofia, and the next morning: two service days.
    const friday = new Date('2026-10-09T20:00:00Z')
    const saturdayMorning = new Date('2026-10-10T05:00:00Z')

    it('lists a mark in live.json within the job, with no new snapshot and the pointer untouched', async () => {
      world.clock = friday
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      const pointer = await readJson(currentPath(scope().menuId, scope().venueId))
      store.puts.length = 0

      await mark([items[1] as string], true)
      await runJob(JOB_NAMES.publishLive, scopePayload())
      expect(await readJson(livePathOfMenu())).toEqual({
        version: 1,
        items: { [items[1] as string]: { sold_out: true } },
      })
      expect(store.puts).toEqual([livePathOfMenu()])
      expect(await snapshotRows()).toHaveLength(1)
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toEqual(pointer)

      // Unmarking takes it out again.
      await mark([items[1] as string], false)
      await runJob(JOB_NAMES.publishLive, scopePayload())
      expect(await readJson(livePathOfMenu())).toEqual({ version: 1, items: {} })
    })

    it("drops yesterday's marks after 07:00 without a publish, and a publish then is a no-op", async () => {
      world.clock = friday
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      await mark([items[1] as string, items[2] as string], true)
      await runJob(JOB_NAMES.publishLive, scopePayload())
      expect(
        Object.keys(((await readJson(livePathOfMenu())) as { items: object }).items),
      ).toHaveLength(2)

      world.clock = saturdayMorning
      await runJob(JOB_NAMES.publishLive, scopePayload())
      expect(await readJson(livePathOfMenu())).toEqual({ version: 1, items: {} })

      // The 08:00 snapshot has the same content as the 23:00 one: the marks were never in it.
      await runJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))
      expect((await lastRun('publish_menu')).counters).toMatchObject({ unchanged: 1 })
      expect(await snapshotRows()).toHaveLength(1)
    })

    describe('the rollover tick', () => {
      const tick = (asks: LiveAsks) =>
        queueLiveRollovers({
          pool: world.pool,
          log: world.context.log,
          now: world.context.now,
          enqueue: world.context.queue.send,
          asks,
        })
      const liveJobs = () => world.enqueued.filter((job) => job.name === JOB_NAMES.publishLive)

      it('asks for live.json when a menu is first seen and when its service day changes, not otherwise', async () => {
        world.clock = friday
        await runJob(JOB_NAMES.publishMenu, publishPayload())
        const asks: LiveAsks = new Map()

        expect(await tick(asks)).toMatchObject({
          checked: 1,
          rolledOver: 1,
          reasserted: 0,
          failed: 0,
        })
        expect(liveJobs()).toHaveLength(1)
        expect(liveJobs()[0]).toMatchObject({
          data: scopePayload(),
          singletonKey: `${world.menuId}:${world.venueId}`,
        })
        const ask = asks.get(`${world.menuId}:${world.venueId}`)
        expect(ask?.lastLiveServiceDate).toBe('2026-10-09')

        // A minute later: nothing.
        world.clock = new Date(friday.getTime() + 60_000)
        expect(await tick(asks)).toMatchObject({ rolledOver: 0, reasserted: 0 })
        expect(liveJobs()).toHaveLength(1)

        // 06:00 and 06:59:59 are still Friday's service day: no rollover (a long gap since the
        // last ask is only the repair, below).
        world.clock = new Date('2026-10-10T03:00:00Z')
        expect(await tick(asks)).toMatchObject({ rolledOver: 0 })
        world.clock = new Date('2026-10-10T03:59:59Z')
        expect(await tick(asks)).toMatchObject({ rolledOver: 0 })
        expect(asks.get(`${world.menuId}:${world.venueId}`)?.lastLiveServiceDate).toBe('2026-10-09')
        const before = liveJobs().length

        // 07:00:00 is Saturday's service day and asks.
        world.clock = new Date('2026-10-10T04:00:00Z')
        expect(await tick(asks)).toMatchObject({ rolledOver: 1 })
        expect(liveJobs()).toHaveLength(before + 1)
        expect(asks.get(`${world.menuId}:${world.venueId}`)?.lastLiveServiceDate).toBe('2026-10-10')
        // And not again a minute later.
        world.clock = new Date('2026-10-10T04:01:00Z')
        expect(await tick(asks)).toMatchObject({ rolledOver: 0, reasserted: 0 })
      })

      it('asks again after a while on the same day, as a repair, and again after a restart', async () => {
        world.clock = friday
        await runJob(JOB_NAMES.publishMenu, publishPayload())
        const asks: LiveAsks = new Map()
        await tick(asks)
        world.clock = new Date(friday.getTime() + REASSERT_AFTER_MS - 1000)
        expect((await tick(asks)).reasserted).toBe(0)
        world.clock = new Date(friday.getTime() + REASSERT_AFTER_MS)
        expect(await tick(asks)).toMatchObject({ rolledOver: 0, reasserted: 1 })
        expect(liveJobs()).toHaveLength(2)
        // A restarted worker has no memory: it asks once for every published menu.
        expect(await tick(new Map())).toMatchObject({ rolledOver: 1 })
        expect(liveJobs()).toHaveLength(3)
      })

      it('does not count an ask that could not be queued, so the next tick tries again', async () => {
        world.clock = friday
        await runJob(JOB_NAMES.publishMenu, publishPayload())
        const asks: LiveAsks = new Map()
        const failing = await queueLiveRollovers({
          pool: world.pool,
          log: world.context.log,
          now: world.context.now,
          enqueue: async () => {
            throw new Error('queue down')
          },
          asks,
        })
        expect(failing).toMatchObject({ rolledOver: 0, failed: 1 })
        expect(asks.size).toBe(0)
        expect(await tick(asks)).toMatchObject({ rolledOver: 1 })
      })

      it('asks for nothing before the first publish', async () => {
        world.clock = friday
        expect(await tick(new Map())).toMatchObject({ checked: 0, rolledOver: 0 })
        expect(liveJobs()).toEqual([])
      })

      it('is a registered job that runs every minute in Europe/Sofia, and runs without sealing keys', async () => {
        const definition = jobs.get(JOB_NAMES.publishLiveTick)
        expect(definition?.schedule).toEqual({ cron: '* * * * *', tz: 'Europe/Sofia' })
        world.clock = friday
        await runJob(JOB_NAMES.publishMenu, publishPayload())
        await runJob(JOB_NAMES.publishLiveTick, {})
        expect(liveJobs()).toHaveLength(1)
        // The same process remembers: the second tick of the same minute asks for nothing.
        await runJob(JOB_NAMES.publishLiveTick, {})
        expect(liveJobs()).toHaveLength(1)
      })

      it("remakes live.json after 07:00 when the tick's ask is run", async () => {
        world.clock = friday
        await runJob(JOB_NAMES.publishMenu, publishPayload())
        await mark([items[3] as string], true)
        await runJob(JOB_NAMES.publishLive, scopePayload())
        expect(((await readJson(livePathOfMenu())) as { items: object }).items).toEqual({
          [items[3] as string]: { sold_out: true },
        })

        const asks: LiveAsks = new Map()
        await tick(asks)
        world.clock = saturdayMorning
        expect(await tick(asks)).toMatchObject({ rolledOver: 1 })
        // The job the tick queued is the ordinary publish-live of the menu.
        const queued = liveJobs().at(-1)
        await runJob(JOB_NAMES.publishLive, queued?.data as object)
        expect(await readJson(livePathOfMenu())).toEqual({ version: 1, items: {} })
      })
    })
  })

  describe('two automatic publishes in the merge window (the real queue)', () => {
    let worker: Worker

    beforeEach(async () => {
      const logger = await createLogger({
        level: 'silent',
        pretty: false,
        destination: { write: () => undefined },
      })
      const config: WorkerConfig = {
        databaseUrl: db.appUrl,
        purgeDatabaseUrl: null,
        workerId: 'publish-merge-test',
        healthPort: 0,
        privateHosts: [],
        logLevel: 'silent',
        prettyLogs: false,
        seal: null,
        barsy: { env: 'test', allowedHostSuffixes: ['.barsyonline.com'], productionHosts: [] },
        sim: { env: 'test', allowHosts: [] },
        assets: { kind: 'local', dir: tmpdir() },
        publish: { kind: 'local', dir: root },
        revealToken: null,
        billIdKey: null,
        posSync: true,
        send: false,
      }
      worker = await startWorker(config, { logger, jobs: [...jobs.values()] })
    }, SETUP_TIMEOUT_MS)
    afterEach(async () => {
      await worker?.stop()
    })

    it('the queues keep one run per key (short, grouped by key; #308)', async () => {
      for (const name of [JOB_NAMES.publishMenu, JOB_NAMES.publishFiles, JOB_NAMES.publishLive]) {
        expect(await worker.boss.getQueue(name), name).toMatchObject({
          policy: 'short',
          deadLetter: `${name}.dead`,
        })
      }
      expect(await worker.boss.getQueue(JOB_NAMES.assetVariants)).toMatchObject({
        policy: 'exclusive',
      })
    })

    it('is one publish, with everything that changed by the time it runs', async () => {
      const auto = prepareJob(JOB_NAMES.publishMenu, publishPayload('auto_sync'))
      // The real delay is 30 s (core/jobs.test.ts); a second keeps this test short.
      const send = () =>
        worker.boss.send(JOB_NAMES.publishMenu, auto.data, {
          singletonKey: auto.singletonKey,
          startAfter: 1,
        })

      await change([manual(items[0] as string, 'price', eur(611))])
      expect(await send()).toEqual(expect.any(String))
      // A second sync finishes while the first job still waits: it joins it.
      await change([manual(items[1] as string, 'price', eur(622))])
      expect(await send()).toBeNull()

      const deadline = Date.now() + 30_000
      while (
        (await runsOf('publish_menu')).length === 0 ||
        (await lastRun('publish_menu')).status === 'running'
      ) {
        if (Date.now() > deadline) throw new Error('the publish never ran')
        await sleep(200)
      }
      // Time for a second job to run, if there were one.
      await sleep(2_500)

      expect(await runsOf('publish_menu')).toHaveLength(1)
      const rows = await snapshotRows()
      expect(rows).toHaveLength(1)
      const body = (
        await loadCurrentSnapshot(
          world.pool,
          seedCan('publish.see', world.tenantId, scope().venueId),
          scope().menuId,
        )
      )?.body
      expect(body?.items[items[0] as NodeId]?.price?.amount_minor).toBe(611)
      expect(body?.items[items[1] as NodeId]?.price?.amount_minor).toBe(622)
      expect(await readJson(currentPath(scope().menuId, scope().venueId))).toMatchObject({
        version: 1,
      })
    })
  })

  describe('asset-variants', () => {
    async function storeAsset(bytes: Uint8Array, width: number, height: number) {
      const id = newId('as')
      const storageKey = `tenants/${world.tenantId}/assets/${id}/original.png`
      world.stored.set(storageKey, bytes)
      await createAsset(world.pool, seedAuthority(world.tenantId), {
        actor: 'system',
        id,
        origin: 'upload',
        contentType: 'image/png',
        checksum: createHash('sha256').update(id).digest('hex'),
        width,
        height,
        storageKey,
      })
      return { id: id as AssetId, storageKey }
    }
    const variantsOf = async (id: string) =>
      (
        await world.query<{ variants: unknown }>(
          'select variants from restro.assets where id = $1',
          [id],
        )
      )[0]?.variants
    const sizeOf = async (id: string) => {
      const [row] = await world.query<{ width: number; height: number }>(
        'select width, height from restro.assets where id = $1',
        [id],
      )
      return [row?.width, row?.height]
    }
    /** The size the published menu gives the photo. */
    const publishedSize = async (id: AssetId) => {
      const current = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )
      const entry = current?.body?.assets[id]
      return [entry?.w, entry?.h]
    }
    const metadataOf = async (id: AssetId, width: number) => {
      const bytes = await store.get(variantPath(id, width))
      if (bytes === null) throw new Error(`no variant w${width}`)
      return { bytes, meta: await sharp(Buffer.from(bytes)).metadata() }
    }
    const run = (assetId: string) =>
      runAssetVariants(
        {
          pool: world.pool,
          assets: { get: async (key) => world.stored.get(key) ?? null },
          store,
        },
        { tenantId: world.tenantId, assetId },
      )

    it('a 2000×1500 PNG gives three webp files of 320, 640 and 1280 px, aspect ratio kept', async () => {
      const asset = await storeAsset(await makeImage(2000, 1500), 2000, 1500)
      expect(await run(asset.id)).toMatchObject({ status: 'made', files: [320, 640, 1280] })
      for (const [width, height] of [
        [320, 240],
        [640, 480],
        [1280, 960],
      ] as const) {
        const { meta } = await metadataOf(asset.id, width)
        expect([meta.format, meta.width, meta.height]).toEqual(['webp', width, height])
      }
      expect(await variantsOf(asset.id)).toEqual({ thumb: 320, card: 640, full: 1280 })
      expect([...store.puts].sort()).toEqual(
        [320, 640, 1280].map((width) => variantPath(asset.id, width)).sort(),
      )
    })

    it('a 300 px image gets only one file, at its own width', async () => {
      const asset = await storeAsset(await makeImage(300, 200), 300, 200)
      expect(await run(asset.id)).toMatchObject({ status: 'made', files: [300] })
      expect(store.puts).toEqual([variantPath(asset.id, 300)])
      const { meta } = await metadataOf(asset.id, 300)
      expect([meta.width, meta.height]).toEqual([300, 200])
      expect(await variantsOf(asset.id)).toEqual({ thumb: 300, card: 300, full: 300 })
    })

    it('never makes a variant wider than the original (500 px: 320 and 500)', async () => {
      const asset = await storeAsset(await makeImage(500, 500), 500, 500)
      expect(await run(asset.id)).toMatchObject({ status: 'made', files: [320, 500] })
      expect(await variantsOf(asset.id)).toEqual({ thumb: 320, card: 500, full: 500 })
    })

    it('strips metadata (EXIF) and applies the orientation to the pixels', async () => {
      const original = await makeImage(400, 200, 'jpeg', {
        orientation: 6,
        exif: { IFD0: { Copyright: 'do-not-keep-this' } },
      })
      expect((await sharp(Buffer.from(original)).metadata()).exif).toBeDefined()
      const bytes = await renderVariant(original, 400)
      const meta = await sharp(Buffer.from(bytes)).metadata()
      expect(meta.exif).toBeUndefined()
      expect(meta.orientation).toBeUndefined()
      expect(Buffer.from(bytes).includes(Buffer.from('do-not-keep-this'))).toBe(false)
      // Rotated by its orientation: shown 200 wide and 400 tall.
      expect([meta.width, meta.height]).toEqual([200, 400])

      // The job plans by the shown width, so the 400 x 200 original with orientation 6 is 200 wide.
      const asset = await storeAsset(original, 400, 200)
      expect(await run(asset.id)).toMatchObject({ status: 'made', files: [200] })
      expect(await variantsOf(asset.id)).toEqual({ thumb: 200, card: 200, full: 200 })
    })

    it('the size read at storage is the size the variants are made at, for every turn (#835)', async () => {
      for (const kind of ['jpeg', 'png', 'webp'] as const) {
        for (let orientation = 1; orientation <= 8; orientation++) {
          const bytes = await sharp({
            create: { width: 60, height: 40, channels: 3, background: '#c85028' },
          })
            .withMetadata({ orientation })
            .toFormat(kind)
            .toBuffer()
          const variant = await sharp(Buffer.from(await renderVariant(bytes, 60))).metadata()
          expect(inspectImage(bytes), `${kind} ${orientation}`).toMatchObject({
            ok: true,
            width: variant.width,
            height: variant.height,
          })
          expect(variant.width).toBe(orientation >= 5 ? 40 : 60)
        }
      }
    })

    it('a new photo kept sideways reaches the menu with the size it is shown at (#835)', async () => {
      const bytes = await makeImage(400, 200, 'jpeg', { orientation: 6 })
      const inspected = inspectImage(bytes)
      if (!inspected.ok) throw new Error(inspected.reason)
      const photo = await storeAsset(bytes, inspected.width, inspected.height)
      await run(photo.id)
      await change([
        manual(items[0] as string, 'image', { asset_id: photo.id, alt: {}, focal: null }),
      ])
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      expect(await publishedSize(photo.id)).toEqual([200, 400])
    })

    it('leaves no public file of a photo that was removed while its variants were made', async () => {
      const photo = await storeAsset(await makeImage(900, 600), 900, 600)
      const put = store.put.bind(store)
      store.put = async (file, bytes, options) => {
        await put(file, bytes, options)
        await world.query('delete from restro.assets where id = $1', [photo.id])
      }
      expect(await run(photo.id)).toEqual({ status: 'skipped', reason: 'unknown_asset' })
      expect(store.puts).toHaveLength(3)
      for (const file of store.puts) expect(await store.get(file)).toBeNull()
    })

    it('is idempotent: an asset that has its variants is left alone', async () => {
      const asset = await storeAsset(await makeImage(800, 600), 800, 600)
      expect((await run(asset.id)).status).toBe('made')
      store.puts.length = 0
      expect(await run(asset.id)).toEqual({ status: 'already' })
      expect(store.puts).toEqual([])
    })

    it('throws for a missing original (the queue retries), skips what is not an image', async () => {
      const missing = await storeAsset(await makeImage(100, 100), 100, 100)
      world.stored.delete(missing.storageKey)
      await expect(run(missing.id)).rejects.toThrow(/not in the asset store/)

      const junk = await storeAsset(new TextEncoder().encode('not an image at all'), 10, 10)
      expect(await run(junk.id)).toEqual({ status: 'skipped', reason: 'unreadable' })
      expect(await variantsOf(junk.id)).toBeNull()

      expect(await run(newId('as'))).toEqual({ status: 'skipped', reason: 'unknown_asset' })
      expect(store.puts).toEqual([])
    })

    it('never puts an original or a private path in the publish store', async () => {
      const asset = await storeAsset(await makeImage(900, 900), 900, 900)
      await run(asset.id)
      expect(store.puts.every((file) => /^a\/as_[0-9A-Za-z]+\/w\d+\.webp$/.test(file))).toBe(true)
      expect(store.puts.some((file) => file.includes('original') || file.includes('tenants'))).toBe(
        false,
      )
    })

    it('feeds the next publish: the snapshot names the files, and they exist', async () => {
      const asset = await storeAsset(await makeImage(1600, 1200), 1600, 1200)
      await change([
        manual(items[0] as string, 'image', { asset_id: asset.id, alt: {}, focal: null }),
      ])
      // Before the variants exist the image is left out, not linked to nothing.
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      let body = (
        await loadCurrentSnapshot(
          world.pool,
          seedCan('publish.see', world.tenantId, scope().venueId),
          scope().menuId,
        )
      )?.body
      expect(body?.assets).toEqual({})

      await run(asset.id)
      await runJob(JOB_NAMES.publishMenu, publishPayload())
      body = (
        await loadCurrentSnapshot(
          world.pool,
          seedCan('publish.see', world.tenantId, scope().venueId),
          scope().menuId,
        )
      )?.body
      const entry = body?.assets[asset.id]
      expect(entry?.variants).toEqual({
        thumb: `/a/${asset.id}/w320.webp`,
        card: `/a/${asset.id}/w640.webp`,
        full: `/a/${asset.id}/w1280.webp`,
      })
      for (const variant of Object.values(entry?.variants ?? {})) {
        expect(await store.get(variant.slice(1))).not.toBeNull()
      }
      // The snapshot FILE carries the same.
      const current = await loadCurrentSnapshot(
        world.pool,
        seedCan('publish.see', world.tenantId, scope().venueId),
        scope().menuId,
      )
      expect(
        ((await readJson(snapshotPath(current?.id as SnapshotId))) as typeof body)?.assets[asset.id]
          ?.variants.card,
      ).toBe(`/a/${asset.id}/w640.webp`)
    })

    describe('the backfill', () => {
      it('finds only assets without variants, makes them, and finds nothing the second time', async () => {
        const a = await storeAsset(await makeImage(700, 500), 700, 500)
        const b = await storeAsset(await makeImage(350, 350), 350, 350)
        const done = await storeAsset(await makeImage(900, 600), 900, 600)
        await run(done.id)
        store.puts.length = 0

        expect(new Set(await assetsWithoutVariants(world.pool, world.tenantId))).toEqual(
          new Set([a.id, b.id]),
        )
        const log = await createLogger({
          level: 'silent',
          pretty: false,
          destination: { write: () => undefined },
        })
        const deps = {
          pool: world.pool,
          log,
          assets: { get: async (key: string) => world.stored.get(key) ?? null },
          store,
        }
        // The tenants come from the organisation table, which the test world filled.
        const first = await backfillVariants(deps)
        expect(first).toEqual({ found: 2, made: 2, skipped: 0, failed: 0, notMade: [] })
        expect(await variantsOf(a.id)).toEqual({ thumb: 320, card: 640, full: 700 })
        expect(await variantsOf(b.id)).toEqual({ thumb: 320, card: 350, full: 350 })
        // Nothing of the finished asset was touched.
        expect(store.puts.some((file) => file.startsWith(`a/${done.id}/`))).toBe(false)

        expect(await assetsWithoutVariants(world.pool, world.tenantId)).toEqual([])
        expect(await backfillVariants(deps)).toEqual({
          found: 0,
          made: 0,
          skipped: 0,
          failed: 0,
          notMade: [],
        })
      })

      it('counts a photo it cannot make and goes on with the others', async () => {
        const broken = await storeAsset(await makeImage(100, 100), 100, 100)
        world.stored.delete(broken.storageKey)
        const fine = await storeAsset(await makeImage(640, 480), 640, 480)
        const log = await createLogger({
          level: 'silent',
          pretty: false,
          destination: { write: () => undefined },
        })
        const summary = await backfillVariants({
          pool: world.pool,
          log,
          assets: { get: async (key: string) => world.stored.get(key) ?? null },
          store,
        })
        expect(summary).toEqual({
          found: 2,
          made: 1,
          skipped: 0,
          failed: 1,
          notMade: [{ assetId: broken.id, reason: 'missing_original' }],
        })
        expect(await variantsOf(fine.id)).not.toBeNull()
        expect(await variantsOf(broken.id)).toBeNull()
      })

      it('takes --force and no other argument: a slip of the keyboard is not a plain run', () => {
        expect(backfillOptions([])).toEqual({ force: false })
        expect(backfillOptions(['--force'])).toEqual({ force: true })
        expect(() => backfillOptions(['--forse'])).toThrow(/--forse/)
        expect(() => backfillOptions(['force'])).toThrow(/force/)
      })

      describe('by force (#835)', () => {
        const backfill = async (options?: { force: boolean }) =>
          backfillVariants(
            {
              pool: world.pool,
              log: await createLogger({
                level: 'silent',
                pretty: false,
                destination: { write: () => undefined },
              }),
              assets: { get: async (key: string) => world.stored.get(key) ?? null },
              store,
            },
            options,
          )
        const nothing = { found: 0, made: 0, skipped: 0, failed: 0 }

        it('makes the files of a wiped publish folder again; a plain run leaves them', async () => {
          const photos = [
            await storeAsset(await makeImage(900, 600), 900, 600),
            await storeAsset(await makeImage(300, 200), 300, 200),
          ]
          for (const photo of photos) await run(photo.id)
          const files = [...store.puts]
          const before = await Promise.all(files.map((file) => store.get(file)))
          expect(files).toHaveLength(4)
          for (const file of files) await store.delete(file)
          store.puts.length = 0

          expect(await backfill()).toMatchObject(nothing)
          expect(store.puts).toEqual([])

          // Twice: the second run does the same again and changes nothing.
          for (let time = 0; time < 2; time++) {
            expect(await backfill({ force: true })).toMatchObject({ found: 2, made: 2 })
            expect(await Promise.all(files.map((file) => store.get(file)))).toEqual(before)
          }
          expect(await sizeOf(photos[0]?.id ?? '')).toEqual([900, 600])
          expect(await sizeOf(photos[1]?.id ?? '')).toEqual([300, 200])
        })

        it('corrects the size of a photo stored before; guests get it with the next publish', async () => {
          // As such a row is today: the file's own sides, and variants that exist already.
          const photo = await storeAsset(
            await makeImage(400, 200, 'jpeg', { orientation: 6 }),
            400,
            200,
          )
          await setAssetVariants(world.pool, seedAuthority(world.tenantId, 'upkeep'), photo.id, {
            thumb: 200,
            card: 200,
            full: 200,
          })
          await change([
            manual(items[0] as string, 'image', { asset_id: photo.id, alt: {}, focal: null }),
          ])
          await runJob(JOB_NAMES.publishMenu, publishPayload())
          expect(await publishedSize(photo.id)).toEqual([400, 200])

          expect(await backfill()).toMatchObject(nothing)
          expect(await sizeOf(photo.id)).toEqual([400, 200])

          expect(await backfill({ force: true })).toMatchObject({ found: 1, made: 1 })
          expect(await sizeOf(photo.id)).toEqual([200, 400])
          const { meta } = await metadataOf(photo.id, 200)
          expect([meta.width, meta.height]).toEqual([200, 400])
          // Nothing published by itself.
          expect(await snapshotRows()).toHaveLength(1)
          expect(await publishedSize(photo.id)).toEqual([400, 200])

          await runJob(JOB_NAMES.publishMenu, publishPayload())
          expect(await publishedSize(photo.id)).toEqual([200, 400])
          expect(await snapshotRows()).toHaveLength(2)

          // A second forced run leaves nothing new to publish.
          await backfill({ force: true })
          await runJob(JOB_NAMES.publishMenu, publishPayload())
          expect(await snapshotRows()).toHaveLength(2)
        })

        it('goes on past a missing and an unreadable original, and names both', async () => {
          const missing = await storeAsset(await makeImage(100, 100), 100, 100)
          world.stored.delete(missing.storageKey)
          const junk = await storeAsset(new TextEncoder().encode('not an image at all'), 10, 10)
          const fine = await storeAsset(await makeImage(640, 480), 640, 480)
          await run(fine.id)
          store.puts.length = 0

          const summary = await backfill({ force: true })
          expect(summary).toMatchObject({ found: 3, made: 1, skipped: 1, failed: 1 })
          expect(backfillExitCode(summary)).toBe(1)
          expect(new Set(summary.notMade)).toEqual(
            new Set([
              { assetId: missing.id, reason: 'missing_original' },
              { assetId: junk.id, reason: 'unreadable' },
            ]),
          )
          expect(store.puts.sort()).toEqual([variantPath(fine.id, 320), variantPath(fine.id, 640)])
        })

        it('ends as a failure for an unreadable original alone, and well when all were made', async () => {
          const fine = await storeAsset(await makeImage(640, 480), 640, 480)
          expect(backfillExitCode(await backfill({ force: true }))).toBe(0)

          const junk = await storeAsset(new TextEncoder().encode('not an image at all'), 10, 10)
          const summary = await backfill({ force: true })
          expect(summary).toMatchObject({ found: 2, made: 1, skipped: 1, failed: 0 })
          expect(summary.notMade).toEqual([{ assetId: junk.id, reason: 'unreadable' }])
          expect(backfillExitCode(summary)).toBe(1)
          expect(await variantsOf(fine.id)).not.toBeNull()
        })
      })
    })
  })
})
