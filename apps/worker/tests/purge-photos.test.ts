// The photo cleanup (#830): Postgres with both roles, the local stores, the real step and the real
// nightly tick. It deletes what nobody can bring back, so nearly every test here is a photo that
// must still be there: one per rule of the ticket, one per race, and one per way a run can break.
// `gone()` and `kept()` look at the row and at every file, so a test cannot pass on half of it.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assetStorageKey,
  LocalAssetStore,
  LocalPublishStore,
  publishPutOptions,
  variantPath,
} from '@restro/assets'
import {
  type AssetId,
  type ChangeSet,
  DEFAULT_DESIGN,
  JOB_NAMES,
  type NodeId,
  newId,
  PHOTO_GRACE_DAYS,
  PHOTOS_PER_NIGHT,
  prepareJob,
  sha256Hex,
} from '@restro/core'
import { apply, claimStoredAssets, createAsset, setAssetVariants } from '@restro/core/apply'
import { prepareDeletedVenue, prepareMenu, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { openCardPayment } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import type { Job } from 'pg-boss'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createPublishJobs } from '../src/jobs/publish'
import { createPurgeJobs, purgeChangeLog } from '../src/jobs/purge'
import {
  type PhotoPurgeDeps,
  purgeUnusedPhotos,
  TABLES_WITHOUT_PHOTOS,
} from '../src/jobs/purge-photos'
import type { JobDefinition } from '../src/jobs/types'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { createWorld, type World } from './world'

allowSlowSetup()

const hasPurge =
  hasDatabase && (process.env.DATABASE_PURGE_PASSWORD || process.env.DATABASE_URL_PURGE)

const WIDTHS = [320, 640, 1200]
const BYTES = new Uint8Array([1, 2, 3])

describe.skipIf(!hasPurge)('the photo cleanup (as the restro_purge role)', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  let root: string
  let originals: LocalAssetStore
  let sizes: LocalPublishStore
  let purgePool: DbPool
  const told: string[] = []
  /** Set by a test to make the store of the originals refuse; the tick and the step both use it. */
  let refuse: ((key: string) => boolean) | null = null
  /** Photos a test made and meant to keep, let go after it, so no test counts another's. */
  const made: string[] = []

  const assetStore = {
    delete: async (key: string) => {
      if (refuse?.(key)) throw new Error('AccessDenied')
      await originals.delete(key)
    },
  }
  const deps = (over: Partial<PhotoPurgeDeps> = {}): PhotoPurgeDeps => ({
    purgePool,
    pool: world.pool,
    assetStore,
    publishStore: sizes,
    ...over,
  })
  const run = (over: Partial<PhotoPurgeDeps> = {}, limit = 100) =>
    purgeUnusedPhotos(deps(over), { tenantId: world.tenantId, now: new Date(), limit })

  const asOwner = (statement: string, params: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, (client) => client.query(statement, params))
  /** Sets a photo's own columns as the owner, past the trigger that keeps `updated_at` current. */
  const setAsset = (id: string, assignments: string, params: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(`update restro.assets set ${assignments} where id = $1`, [id, ...params])
      await client.query('commit')
    })
  const age = (id: string, days: number) =>
    setAsset(
      id,
      'created_at = now() - make_interval(days => $2), updated_at = now() - make_interval(days => $2)',
      [days],
    )

  /** A stored photo with its original and its sizes, `days` old and used by nothing. */
  async function photo(days = 100): Promise<AssetId> {
    const id = newId('as')
    const storageKey = assetStorageKey(world.tenantId, id, 'image/jpeg')
    await originals.put(storageKey, BYTES, 'image/jpeg')
    for (const width of WIDTHS) {
      const file = variantPath(id, width)
      await sizes.put(file, BYTES, publishPutOptions(file))
    }
    await createAsset(world.pool, seedAuthority(world.tenantId), {
      actor: 'system',
      id,
      origin: 'upload',
      contentType: 'image/jpeg',
      checksum: sha256Hex(id),
      width: 1200,
      height: 800,
      storageKey,
    })
    await setAssetVariants(world.pool, seedAuthority(world.tenantId, 'upkeep'), id, {
      thumb: 320,
      card: 640,
      full: 1200,
    })
    await age(id, days)
    made.push(id)
    return id
  }
  async function stateOf(id: AssetId) {
    const { rows } = await asOwner('select 1 from restro.assets where id = $1', [id])
    const files = await Promise.all([
      originals.get(assetStorageKey(world.tenantId, id, 'image/jpeg')),
      ...WIDTHS.map((width) => sizes.get(variantPath(id, width))),
    ])
    return { row: rows.length === 1, files: files.filter((file) => file !== null).length }
  }
  const KEPT = { row: true, files: 1 + WIDTHS.length }
  const GONE = { row: false, files: 0 }
  const LEFT_BEHIND = { row: false, files: 1 + WIDTHS.length }
  /** Runs the step and says the photo stayed, beside a photo nothing uses, which must go. */
  async function expectKept(id: AssetId, over: Partial<PhotoPurgeDeps> = {}) {
    const control = await photo()
    await run(over)
    expect(await stateOf(control), 'the unused photo beside it').toEqual(GONE)
    expect(await stateOf(id)).toEqual(KEPT)
  }

  async function change(ops: unknown[]) {
    const result = await apply(
      world.pool,
      world.tenantId,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_test',
        observedAt: new Date().toISOString(),
        ops,
      } as ChangeSet,
      seedAuthority(world.tenantId),
    )
    expect(result.rejected).toEqual([])
  }
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const picture = (id: string) => ({ asset_id: id, alt: {}, focal: null })
  /** An item in a section of `menuId`, showing the photo. */
  async function itemWith(id: AssetId, menuId = world.menuId): Promise<NodeId> {
    const section = newId('nd')
    const item = newId('nd')
    await change([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menuId },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Секция', en_US: 'Section' }),
      { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
      manual(item, 'name', { bg_BG: 'Артикул', en_US: 'Item' }),
      manual(item, 'price', { amount_minor: 700, currency: 'EUR' }),
      manual(item, 'allergens', []),
      manual(item, 'image', picture(id)),
      { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
    ])
    return item
  }
  /** Drops every trace of the item's changes from the Log, as its 61 days would. */
  const forgetChanges = async (item: string) => {
    await asOwner("update restro.events set at = now() - interval '62 days' where node_id = $1", [
      item,
    ])
    await purgeChangeLog({ purgePool }, { tenantId: world.tenantId, now: new Date() })
  }

  function jobs(): Map<string, JobDefinition> {
    if (db.purgeUrl === null) throw new Error('no purge role')
    return new Map(
      [
        ...createPublishJobs({ publishStore: sizes, assetStore: originals }),
        ...createPurgeJobs({
          purgeDatabaseUrl: db.purgeUrl,
          publishStore: sizes,
          assetStore,
          notify: async (text) => void told.push(text),
        }),
      ].map((job) => [job.name, job]),
    )
  }
  async function runJob(name: string, data: object) {
    const item = {
      id: newId('jb'),
      name,
      data,
      signal: new AbortController().signal,
      retryCount: 0,
    }
    await jobs()
      .get(name)
      ?.handler([item as unknown as Job<object>], world.context)
  }
  const lastTick = async () =>
    (
      await world.query<{ status: string; counters: Record<string, number> }>(
        "select status, counters from restro.job_runs where tenant_id = $1 and kind = 'purge_tick' order by created_at desc limit 1",
        [world.tenantId],
      )
    )[0]

  /** Runs `during` once some session waits for a lock another one holds. */
  async function onceSomebodyWaits(during: () => Promise<void>) {
    await vi.waitFor(
      async () => {
        const { rows } = await asOwner(
          `select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        )
        expect(rows).toHaveLength(1)
      },
      { timeout: 20_000, interval: 50 },
    )
    await during()
  }
  /** Runs `work` on an owner connection inside a transaction it commits itself. */
  const holding = (work: (client: pg.Client) => Promise<void>) =>
    withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      try {
        await work(client)
      } finally {
        await client.query('rollback')
      }
    })
  const holdDocumentLock = (client: pg.Client) =>
    client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `restro:document:${world.tenantId}`,
    ])

  beforeAll(async () => {
    db = await createTestDatabase()
    if (db.purgeUrl === null) throw new Error('no purge role')
    fake.listen()
    root = await mkdtemp(path.join(tmpdir(), 'restro-worker-photos-'))
    originals = new LocalAssetStore({
      rootDir: path.join(root, 'originals'),
      signingSecret: 'fake-'.repeat(8),
    })
    sizes = new LocalPublishStore({ rootDir: path.join(root, 'published') })
    world = await createWorld(fake, { database: db })
    purgePool = createPool(db.purgeUrl, { max: 1, applicationName: 'restro-photo-tests' })
  }, SETUP_TIMEOUT_MS)

  afterEach(async () => {
    refuse = null
    told.length = 0
    // Young again: a photo one test kept is no candidate of the next.
    for (const id of made.splice(0)) await setAsset(id, 'updated_at = now()')
  })

  afterAll(async () => {
    await purgePool?.end()
    await world?.close()
    fake.close()
    await db?.drop()
    await rm(root, { recursive: true, force: true })
  })

  describe('what goes', () => {
    it('removes an old photo nothing uses: its row, its original and every size', async () => {
      const id = await photo()

      expect(await run()).toEqual({ removed: 1, filesRemoved: 1, failures: [] })

      expect(await stateOf(id)).toEqual(GONE)
      const log = await world.query<{ kind: string; counts: Record<string, number> }>(
        'select kind, counts from restro.purge_log where subject_id = $1 order by seq',
        [id],
      )
      expect(log).toEqual([
        { kind: 'service', counts: { assets: 1, original_jpg: 1, w320: 1, w640: 1, w1200: 1 } },
        { kind: 'service', counts: { asset_files: 4 } },
      ])
      expect(await run()).toEqual({ removed: 0, filesRemoved: 0, failures: [] })
    })
  })

  describe('what is kept', () => {
    it("an item's photo", async () => {
      const id = await photo()
      const item = await itemWith(id)
      await forgetChanges(item)
      await expectKept(id)
    })

    it("a hidden item's photo, and a removed item's", async () => {
      const [hidden, removed] = [await photo(), await photo()]
      const items = [await itemWith(hidden), await itemWith(removed)]
      await change([
        manual(items[0] as string, 'visible', false),
        { op: 'setNodeStatus', node: { id: items[1] }, status: 'archived' },
      ])
      for (const item of items) await forgetChanges(item)
      await expectKept(hidden)
      expect(await stateOf(removed)).toEqual(KEPT)
    })

    it("a section's photo and a choice's, whatever the field is called", async () => {
      const [ofSection, ofChoice] = [await photo(), await photo()]
      const items = [await itemWith(ofSection), await itemWith(ofChoice)] as const
      const [group, choice] = [newId('nd'), newId('nd')]
      const child = (id: string, nodeType: string, parent: string) => ({
        op: 'createNode',
        id,
        nodeType,
        parent: { id: parent },
        status: 'active',
        sortKey: 'end',
      })
      await change([child(group, 'modifier_group', items[1]), child(choice, 'option', group)])
      const [placed] = await world.query<{ section_id: string }>(
        'select section_id from restro.placements where item_id = $1',
        [items[0]],
      )
      // The rows as they are, on the other kinds of node and in a field this test makes up: the
      // step may not depend on the field's name.
      for (const [item, node] of [
        [items[0], placed?.section_id],
        [items[1], choice],
      ]) {
        const { rowCount } = await asOwner(
          `update restro.field_values set node_id = $2, field_key = 'cover'
            where node_id = $1 and field_key = 'image'`,
          [item, node],
        )
        expect(rowCount).toBe(1)
        await forgetChanges(item as string)
      }
      await expectKept(ofSection)
      expect(await stateOf(ofChoice)).toEqual(KEPT)
    })

    it("a venue's logo", async () => {
      const id = await photo()
      await change([
        {
          op: 'setDesign',
          venueId: world.venueId,
          expectedRevision: 0,
          design: { ...DEFAULT_DESIGN, logo_asset_id: id },
        },
      ])
      await asOwner('delete from restro.events where tenant_id = $1', [world.tenantId])
      await expectKept(id)
    })

    it('a photo a saved Style names, which only the app role can read', async () => {
      const id = await photo()
      const style = newId('ds')
      await asOwner(
        `insert into restro.design_styles
           (id, tenant_id, name, style, style_values, layer, source, actor, job_id, change_set_id)
         values ($1, $2, 'Spare', 'basic', $3, 'manual', 'manual', 'user:us_test', $4, $5)`,
        [style, world.tenantId, JSON.stringify({ spare: [id] }), newId('jb'), newId('cs')],
      )
      await expectKept(id)
      await asOwner('delete from restro.design_styles where id = $1', [style])
    })

    it('a photo Undo can bring back, until its change leaves the Log', async () => {
      const [before, after] = [await photo(), await photo()]
      const item = await itemWith(before)
      await change([manual(item, 'image', picture(after))])
      // Only the Log's old value names the first photo now.
      await asOwner('delete from restro.events where node_id = $1 and old_value is null', [item])
      await expectKept(before)

      await forgetChanges(item)
      await run()
      expect(await stateOf(before)).toEqual(GONE)
      expect(await stateOf(after)).toEqual(KEPT)
    })

    it('a photo a stored menu version shows', async () => {
      const [shown, next] = [await photo(), await photo()]
      const item = await itemWith(shown)
      await runJob(
        JOB_NAMES.publishMenu,
        prepareJob(JOB_NAMES.publishMenu, {
          tenantId: world.tenantId,
          menuId: world.menuId,
          venueId: world.venueId,
          reason: 'manual',
          actor: 'user:us_test',
        }).data,
      )
      await change([manual(item, 'image', picture(next))])
      await forgetChanges(item)
      const [version] = await world.query(
        'select 1 from restro.snapshots where strpos(body::text, $1) > 0',
        [shown],
      )
      expect(version).toBeDefined()
      await expectKept(shown)
    })

    it('a photo uploaded a few days ago, whatever its row says of later', async () => {
      const id = await photo(PHOTO_GRACE_DAYS - 1)
      await expectKept(id)
    })

    it.each([
      ['whose sizes are not made yet', 'variants = null'],
      ['whose record of its sizes does not read', `variants = '{"thumb": 320}'`],
      ['whose upload has not finished', "status = 'pending'"],
      ['whose processing failed', "status = 'failed'"],
      ['whose file is not where a photo of its own would be', "storage_key = 'tenants/x/a.jpg'"],
      ['of a type this version does not know', "content_type = 'image/avif'"],
      ['touched since', 'updated_at = now()'],
    ])('a photo %s', async (_what, assignment) => {
      const id = await photo()
      await setAsset(id, assignment)
      await expectKept(id)
    })

    it("another organisation's photo, though nothing uses it", async () => {
      const id = await photo()
      const other = newId('tn')
      await asOwner(
        `insert into restro.tenants (id, name) values ($1, 'Another club')
           on conflict do nothing`,
        [other],
      )
      await setAsset(id, 'tenant_id = $2', [other])
      await expectKept(id)
    })

    it("a deleted venue's photo another venue uses; the rest go the night after", async () => {
      const [shared, own] = [await photo(), await photo()]
      const closing = (
        await prepareVenue(world.pool, world.tenantId, {
          name: 'Closing',
          slug: testSlug('closing'),
        })
      ).id
      const menu = (await prepareMenu(world.pool, world.tenantId, closing)).id
      const items = [await itemWith(shared, menu), await itemWith(own, menu)]
      const survivor = await itemWith(shared)
      await prepareDeletedVenue(world.pool, world.tenantId, closing, { openCardPayment })
      await asOwner(
        "update restro.venues set archived_at = now() - interval '400 days' where id = $1",
        [closing],
      )
      for (const item of [...items, survivor]) await forgetChanges(item)

      await runJob(JOB_NAMES.purgeTick, {})
      expect(await lastTick()).toMatchObject({
        status: 'completed',
        counters: { venues: 1, photos: 0 },
      })
      expect(await stateOf(own)).toEqual(KEPT)

      await runJob(JOB_NAMES.purgeTick, {})
      expect(await lastTick()).toMatchObject({ status: 'completed', counters: { photos: 1 } })
      expect(await stateOf(own)).toEqual(GONE)
      expect(await stateOf(shared)).toEqual(KEPT)
      expect(told).toEqual([])
    })
  })

  describe('a use nobody told the cleanup about', () => {
    const table = 'restro.brand_new'
    const makeTable = async (id: string, ...rights: string[]) => {
      await asOwner(`create table ${table} (n int, whatever jsonb)`)
      await asOwner(`insert into ${table} values (1, $1)`, [JSON.stringify({ deep: [{ id }] })])
      for (const right of rights) await asOwner(right)
    }
    afterEach(() => asOwner(`drop table if exists ${table}`))

    it('is found in a table that is new, by whichever role may read it', async () => {
      for (const role of ['restro_purge', 'restro_app']) {
        const id = await photo()
        await makeTable(id, `grant select on ${table} to ${role}`)
        await expectKept(id)
        await asOwner(`drop table ${table}`)
      }
    })

    it('keeps every photo while a table cannot be read by either role', async () => {
      const [id, unused] = [await photo(), await photo()]
      await makeTable(id)
      await expect(run()).rejects.toThrow()
      expect(await stateOf(id)).toEqual(KEPT)
      expect(await stateOf(unused)).toEqual(KEPT)
    })

    it('keeps every photo while a table would answer "no rows" for want of a policy', async () => {
      const id = await photo()
      await makeTable(
        id,
        `grant select on ${table} to restro_purge, restro_app`,
        `alter table ${table} enable row level security`,
      )
      await expect(run()).rejects.toThrow('brand_new')
      expect(await stateOf(id)).toEqual(KEPT)
    })

    it('has no excuse in the tables left out: each exists, and none has a place for a photo', async () => {
      const { rows } = await asOwner(
        `select c.table_name as name, array_agg(c.column_name::text || ' ' || c.data_type) as columns
           from information_schema.columns c where c.table_schema = 'restro' group by 1`,
      )
      const columns = new Map(rows.map((row) => [row.name as string, row.columns as string[]]))
      for (const name of Object.keys(TABLES_WITHOUT_PHOTOS)) {
        expect(columns.get(name), `${name} is a table`).toBeDefined()
        if (name === 'assets' || name === 'purge_log') continue
        // A tenant's own data is always searched, and so is anything free-form or made for one.
        expect(
          columns
            .get(name)
            ?.filter((column) =>
              /^tenant_id |json|asset|photo|picture|image|logo|avatar/.test(column),
            ),
          name,
        ).toEqual([])
      }
    })
  })

  describe('races', () => {
    it('keeps a photo claimed for reuse just before the cleanup', async () => {
      const id = await photo()
      const claimed = await claimStoredAssets(world.pool, seedAuthority(world.tenantId), {
        actor: 'system',
        checksums: [sha256Hex(id)],
        origin: 'upload',
      })
      expect(claimed.map((row) => row.id)).toEqual([id])
      await expectKept(id)
    })

    it('keeps a photo claimed while the cleanup is deleting it', async () => {
      const id = await photo()
      let cleanup: ReturnType<typeof run> | undefined
      await holding(async (client) => {
        // A claim that has the row and has not committed: the delete has to wait for it.
        await client.query('update restro.assets set updated_at = now() where id = $1', [id])
        cleanup = run()
        await onceSomebodyWaits(async () => void (await client.query('commit')))
      })
      expect(await cleanup).toMatchObject({ removed: 0 })
      expect(await stateOf(id)).toEqual(KEPT)
    })

    it('gives a claim that comes too late nothing, so its caller stores the photo again', async () => {
      const id = await photo()
      let claim: ReturnType<typeof claimStoredAssets> | undefined
      await holding(async (client) => {
        await client.query('delete from restro.assets where id = $1', [id])
        claim = claimStoredAssets(world.pool, seedAuthority(world.tenantId), {
          actor: 'system',
          ids: [id],
        })
        await onceSomebodyWaits(async () => void (await client.query('commit')))
      })
      expect(await claim).toEqual([])
    })

    it('keeps a photo put on an item between the first search and the delete', async () => {
      const [id, other] = [await photo(), await photo()]
      const item = await itemWith(other)
      let cleanup: ReturnType<typeof run> | undefined
      await holding(async (client) => {
        await holdDocumentLock(client)
        cleanup = run()
        // The first search is over and found the photo unused; the change commits only now.
        await onceSomebodyWaits(async () => {
          await client.query(
            "update restro.field_values set value = $2 where node_id = $1 and field_key = 'image'",
            [item, JSON.stringify(picture(id))],
          )
          await client.query('commit')
        })
      })
      expect(await cleanup).toMatchObject({ removed: 0 })
      expect(await stateOf(id)).toEqual(KEPT)
    })

    it('keeps an upload that is not on any item yet, through every state of it', async () => {
      const id = await photo(0)
      await expectKept(id)
      await setAsset(id, "status = 'pending', variants = null")
      await expectKept(id)
    })

    it('removes each photo once when two workers run the cleanup together', async () => {
      const [used, ...unused] = [await photo(), await photo(), await photo(), await photo()]
      await itemWith(used as AssetId)
      const second = createPool(db.purgeUrl as string, { max: 1, applicationName: 'second-worker' })
      try {
        const results = await Promise.all([run(), run({ purgePool: second })])
        expect(results.flatMap((result) => result.failures)).toEqual([])
        expect(results.reduce((sum, result) => sum + result.removed, 0)).toBe(unused.length)
      } finally {
        await second.end()
      }
      for (const id of unused) expect(await stateOf(id)).toEqual(GONE)
      expect(await stateOf(used as AssetId)).toEqual(KEPT)
    })
  })

  describe('what it says of the document lock, which every save waits for', () => {
    const lines: { fields: { lockHeldMs?: number }; message: string }[] = []
    const log = { info: (fields: object, message: string) => void lines.push({ fields, message }) }
    const line = (removed: number) => ({
      fields: { lockHeldMs: expect.any(Number), searched: 1, removed },
      message: 'purge: the photo cleanup held the document lock',
    })
    afterEach(() => {
      lines.length = 0
    })

    it('how long it held it, without the wait before it, and counts only', async () => {
      await photo()
      const waitedMs = 1500
      await holding(async (client) => {
        await holdDocumentLock(client)
        const running = run({ log })
        await onceSomebodyWaits(async () => {
          await new Promise((resolve) => setTimeout(resolve, waitedMs))
          await client.query('rollback')
        })
        await running
      })
      // Equal, not only alike: an organisation or a photo in the line would fail here.
      expect(lines).toEqual([line(1)])
      expect(lines[0]?.fields.lockHeldMs).toBeLessThan(waitedMs)
      // Nothing to remove takes no lock, and says nothing.
      await run({ log })
      expect(lines).toHaveLength(1)
    })

    it('also when the run broke off while it held it', async () => {
      await photo()
      await holding(async (client) => {
        await client.query('lock table restro.purge_log in exclusive mode')
        const failed = expect(run({ log })).rejects.toThrow()
        await onceSomebodyWaits(async () => {
          await asOwner(
            `select pg_cancel_backend(pid) from pg_stat_activity
              where datname = current_database() and application_name = 'restro-photo-tests'`,
          )
        })
        await failed
      })
      expect(lines).toEqual([line(0)])
    })

    it('in the nightly job’s own log', async () => {
      await photo()
      world.logLines.length = 0
      await runJob(JOB_NAMES.purgeTick, {})
      const said = world.logLines.filter((text) => text.includes('held the document lock'))
      expect(said).toHaveLength(1)
      expect(JSON.parse(said[0] as string)).toMatchObject({ searched: 1, removed: 1 })
    })
  })

  describe('a run that breaks', () => {
    it('keeps the photo whole when it breaks off after the delete and before the commit', async () => {
      const id = await photo()
      await holding(async (client) => {
        // The row is deleted by now; the transaction waits to write its line of the purge log.
        await client.query('lock table restro.purge_log in exclusive mode')
        const failed = expect(run()).rejects.toThrow()
        await onceSomebodyWaits(async () => {
          await asOwner(
            `select pg_cancel_backend(pid) from pg_stat_activity
              where datname = current_database() and application_name = 'restro-photo-tests'`,
          )
        })
        await failed
      })
      expect(await stateOf(id)).toEqual(KEPT)
    })

    it('finishes the files the next night when it is killed after the commit', async () => {
      const id = await photo()
      let reached = false
      // The process stops here: this promise never settles, as nothing after it ever ran.
      void run({
        publishStore: {
          delete: () => {
            reached = true
            return new Promise<void>(() => undefined)
          },
        },
      })
      await vi.waitFor(() => expect(reached).toBe(true), { timeout: 20_000 })
      expect(await stateOf(id)).toEqual(LEFT_BEHIND)

      // Even with no allowance for a new photo.
      expect(await run({}, 0)).toEqual({ removed: 0, filesRemoved: 1, failures: [] })
      expect(await stateOf(id)).toEqual(GONE)
    })

    it('never deletes the files of a photo whose row is back', async () => {
      const id = await photo()
      const { rows } = await asOwner('select * from restro.assets where id = $1', [id])
      refuse = () => true
      expect((await run()).failures).toHaveLength(1)
      refuse = null
      // A database put back from the copy of the night before.
      await asOwner(
        'insert into restro.assets select * from json_populate_record(null::restro.assets, $1)',
        [JSON.stringify(rows[0])],
      )
      await setAsset(id, 'updated_at = now()')
      expect(await run()).toEqual({ removed: 0, filesRemoved: 0, failures: [] })
      const original = assetStorageKey(world.tenantId, id, 'image/jpeg')
      expect(await originals.get(original)).not.toBeNull()
    })

    it('tells the team about a file it cannot delete, removes no more, and tries again', async () => {
      const [stuck, waiting] = [await photo(200), await photo(100)]
      refuse = (key) => key.includes(stuck)
      expect(await run({}, 1)).toMatchObject({
        removed: 1,
        filesRemoved: 0,
        failures: [{ photoId: stuck }],
      })

      await runJob(JOB_NAMES.purgeTick, {})
      // The rest of the night's purge went on, and the run is not a failed one.
      expect(await lastTick()).toMatchObject({ status: 'completed', counters: { photos: 0 } })
      expect(told).toHaveLength(1)
      expect(told[0]).toContain('AccessDenied')
      expect(told[0]).toContain('still stored')
      expect(told[0]).not.toContain('Nothing of that transaction')
      expect(await stateOf(waiting)).toEqual(KEPT)

      refuse = null
      await runJob(JOB_NAMES.purgeTick, {})
      expect(told).toHaveLength(1)
      expect(await stateOf(stuck)).toEqual(GONE)
      expect(await stateOf(waiting)).toEqual(GONE)
    })

    it('keeps the photos and finishes the night when an organisation cannot be read', async () => {
      const id = await photo()
      await asOwner('create table restro.brand_new (n int)')
      try {
        await runJob(JOB_NAMES.purgeTick, {})
      } finally {
        await asOwner('drop table restro.brand_new')
      }
      expect(await lastTick()).toMatchObject({ status: 'completed', counters: { photos: 0 } })
      expect(told).toHaveLength(1)
      expect(told[0]).toContain('unused photos')
      expect(told[0]).toContain('are kept')
      expect(await stateOf(id)).toEqual(KEPT)
    })
  })

  it('removes no more than its allowance, the oldest first', async () => {
    const [newer, oldest, middle] = [await photo(20), await photo(300), await photo(200)]
    expect(await run({}, 2)).toMatchObject({ removed: 2 })
    expect(await stateOf(oldest)).toEqual(GONE)
    expect(await stateOf(middle)).toEqual(GONE)
    expect(await stateOf(newer)).toEqual(KEPT)
    expect(PHOTOS_PER_NIGHT).toBeLessThanOrEqual(100)
  })
})
