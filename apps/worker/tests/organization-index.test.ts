// The organisation's index on the CDN (D84, D86): Postgres as restro_app, a local publish store,
// the real publish jobs. A venue is listed once its live menu is published, under its address
// name; a renamed venue keeps its old name as a redirect entry; an unpublished or deleted venue
// leaves the list (and loses its own index file); a renamed organisation gets its index under the
// new slug and a redirect under the old one.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  LocalPublishStore,
  organizationIndexPath,
  readOrganizationFile,
  readVenueIndex,
  songQueuePath,
  venueIndexPath,
} from '@restro/assets'
import {
  type ChangeSet,
  JOB_NAMES,
  type NodeId,
  newId,
  prepareJob,
  type VenueId,
} from '@restro/core'
import {
  apply,
  recordOrganizationSlug,
  renameVenueSlug,
  restoreVenue,
  unpublishVenue,
} from '@restro/core/apply'
import {
  prepareDeletedVenue,
  prepareModules,
  prepareOpenedModules,
} from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { openCardPayment } from '@restro/core/service'
import type { Job } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPublishJobs } from '../src/jobs/publish'
import type { JobDefinition } from '../src/jobs/types'
import { writeOrganizationIndex } from '../src/publish/organization-index'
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

/** The deletion asks the real question about prepayments, as the action does (#582). */
const archiveChecks = { openCardPayment }

allowSlowSetup()

describe.skipIf(!hasDatabase)('the organisation index (o/<slug>.json)', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  let root: string
  let store: LocalPublishStore
  let jobs: Map<string, JobDefinition>
  let organizationSlug: string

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
  const index = (slug = organizationSlug) => readOrganizationFile(store, slug)
  const publish = () =>
    runJob(
      JOB_NAMES.publishMenu,
      prepareJob(JOB_NAMES.publishMenu, {
        tenantId: world.tenantId,
        menuId: world.menuId,
        venueId: world.venueId,
        reason: 'manual',
        actor: 'user:us_test',
      }).data,
    )
  const files = () =>
    runJob(JOB_NAMES.publishFiles, {
      tenantId: world.tenantId,
      menuId: world.menuId,
      venueId: world.venueId,
    })

  beforeAll(async () => {
    db = await createTestDatabase()
    fake.listen()
    root = await mkdtemp(path.join(tmpdir(), 'restro-worker-organization-'))
    store = new LocalPublishStore({ rootDir: root })
    world = await createWorld(fake, { database: db })
    jobs = new Map(
      createPublishJobs({
        publishStore: store,
        assetStore: { get: async (key) => world.stored.get(key) ?? null },
      }).map((job) => [job.name, job]),
    )
    const [organization] = await world.query<{ slug: string }>(
      'select slug from restro.auth_organization where id = $1',
      [world.tenantId],
    )
    organizationSlug = organization?.slug ?? ''
    // One section with one priced item, so the menu can be published (V10).
    const section = newId('nd')
    const item = newId('nd')
    const manual = (node: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id: node },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    const result = await apply(
      world.pool,
      world.tenantId,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_test',
        observedAt: new Date().toISOString(),
        ops: [
          {
            op: 'createNode',
            id: section,
            nodeType: 'section',
            parent: { id: world.menuId },
            status: 'active',
            sortKey: 'end',
          },
          manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
          { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
          manual(item, 'name', { bg_BG: 'Мохито', en_US: 'Mojito' }),
          manual(item, 'price', { amount_minor: 900, currency: 'EUR' }),
          manual(item, 'allergens', []),
          { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
        ],
      } as ChangeSet,
      seedAuthority(world.tenantId),
    )
    expect(result.rejected).toEqual([])
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await world?.query('delete from restro.organization_slug_history where organization_id = $1', [
      world.tenantId,
    ])
    await world?.query('delete from restro.auth_organization where id = $1', [world.tenantId])
    await world?.close()
    fake.close()
    await db?.drop()
    await rm(root, { recursive: true, force: true })
  })

  it('lists nothing before a publish, and the venue once its live menu is published', async () => {
    expect(organizationSlug).toMatch(/^sync-/)
    expect(await writeOrganizationIndex({ pool: world.pool, store }, world.tenantId)).toEqual({
      status: 'done',
      slug: organizationSlug,
      venues: 0,
      written: [organizationIndexPath(organizationSlug)],
    })
    expect(await index()).toEqual({
      organization_id: world.tenantId,
      slug: organizationSlug,
      venues: {},
      old_names: {},
    })

    await publish()
    expect(await index()).toEqual({
      organization_id: world.tenantId,
      slug: organizationSlug,
      venues: {
        [world.venueSlug]: {
          venue_id: world.venueId,
          menu_id: world.menuId,
          public_id: world.venuePublicId,
        },
      },
      old_names: {},
    })
    // The venue's own file names the organisation, so the old address leads to the new one.
    expect(await readVenueIndex(store, world.venuePublicId)).toEqual({
      venue_id: world.venueId,
      menu_id: world.menuId,
      slug: world.venueSlug,
      organization: organizationSlug,
    })
    // Nothing to write the second time.
    const again = await writeOrganizationIndex({ pool: world.pool, store }, world.tenantId)
    expect(again.status === 'done' ? again.written : again).toEqual([])
    expect(await writeOrganizationIndex({ pool: world.pool, store }, newId('tn'))).toEqual({
      status: 'unknown_organization',
    })
  })

  it('lists song requests only where the module is on and the venue takes requests (#524)', async () => {
    const entryOf = async () => {
      await writeOrganizationIndex({ pool: world.pool, store }, world.tenantId)
      const file = await index()
      return file && 'venues' in file ? file.venues[world.venueSlug] : undefined
    }
    expect(await entryOf()).not.toHaveProperty('song_requests')

    // The module alone is not enough: the venue must take requests too.
    await prepareOpenedModules(world.pool, world.tenantId, {
      venueId: world.venueId,
      opened: { song_requests: true },
    })
    await prepareModules(world.pool, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: true },
    })
    expect(await entryOf()).not.toHaveProperty('song_requests')

    await world.query(
      `insert into restro.song_settings (tenant_id, venue_id, requests_on, source, actor, job_id)
       values ($1, $2, true, 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId],
    )
    expect(await entryOf()).toHaveProperty('song_requests', true)

    // Off again with the module: the index says nothing about song requests, although the venue
    // still has access to them (D210).
    await prepareModules(world.pool, world.tenantId, {
      venueId: world.venueId,
      modules: { song_requests: false },
    })
    expect(await entryOf()).not.toHaveProperty('song_requests')
    expect(JSON.stringify(await index())).not.toContain('opened')
    await world.query('delete from restro.song_settings where venue_id = $1', [world.venueId])
  })

  it('a renamed venue is listed under its new name, with the old one leading to it', async () => {
    const renamed = testSlug('renamed-club')
    const before = world.venueSlug
    await renameVenueSlug(world.pool, seedAuthority(world.tenantId), world.venueId, renamed)
    await files()
    const file = await index()
    expect(file && 'venues' in file ? Object.keys(file.venues) : null).toEqual([renamed])
    expect(file && 'old_names' in file ? file.old_names : null).toEqual({ [before]: renamed })
  })

  it('an unpublished venue leaves the list and loses its file; a publish brings it back', async () => {
    await unpublishVenue(world.pool, seedAuthority(world.tenantId), world.venueId)
    await files()
    const gone = await index()
    expect(gone && 'venues' in gone ? gone.venues : null).toEqual({})
    expect(await readVenueIndex(store, world.venuePublicId)).toBeNull()

    await publish()
    const back = await index()
    expect(back && 'venues' in back ? Object.keys(back.venues) : null).toHaveLength(1)
    expect(await readVenueIndex(store, world.venuePublicId)).not.toBeNull()
  })

  it('a renamed organisation gets its index under the new slug and a redirect under the old', async () => {
    const renamed = testSlug('night-group')
    await world.query('update restro.auth_organization set slug = $2 where id = $1', [
      world.tenantId,
      renamed,
    ])
    expect(
      await recordOrganizationSlug(world.pool, {
        organizationId: world.tenantId,
        previousSlug: organizationSlug,
      }),
    ).toEqual({ ok: true, recorded: true })
    await runJob(JOB_NAMES.publishOrganizationIndex, { tenantId: world.tenantId })
    expect(await index(organizationSlug)).toEqual({ redirect_to: renamed })
    const moved = await index(renamed)
    expect(moved && 'slug' in moved ? moved.slug : null).toBe(renamed)
    expect(moved && 'venues' in moved ? Object.keys(moved.venues) : null).toHaveLength(1)
    organizationSlug = renamed
  })

  it('a deleted venue leaves the list', async () => {
    await prepareDeletedVenue(world.pool, world.tenantId, world.venueId, archiveChecks)
    await files()
    const file = await index()
    expect(file && 'venues' in file ? file.venues : null).toEqual({})
    expect(await readVenueIndex(store, world.venuePublicId)).toBeNull()
    // A `t/` file is never written for it either; `venueIndexPath` is the only `v/` path.
    expect(venueIndexPath(world.venuePublicId)).toBe(`v/${world.venuePublicId}.json`)
    expect(world.menuId as NodeId).toMatch(/^nd_/)
  })

  it("a deleted venue's song queue file goes, and a restore brings it back with the next publish (#1111)", async () => {
    const queueFile = songQueuePath(world.venueId as VenueId)
    const queueJob = () =>
      runJob(JOB_NAMES.publishSongQueue, { tenantId: world.tenantId, venueId: world.venueId })
    // The test before deleted the venue: bring it back and publish, so it is live again.
    await restoreVenue(world.pool, seedAuthority(world.tenantId), world.venueId)
    await publish()
    expect(await store.get(queueFile)).not.toBeNull()

    // Deleted: the delete action queues the song queue job beside the files job, and both go.
    await prepareDeletedVenue(world.pool, world.tenantId, world.venueId, archiveChecks)
    await queueJob()
    await files()
    expect(await store.get(queueFile)).toBeNull()
    expect(await readVenueIndex(store, world.venuePublicId)).toBeNull()

    // Restored, it is a Draft and its files stay withdrawn ...
    await restoreVenue(world.pool, seedAuthority(world.tenantId), world.venueId)
    expect(await store.get(queueFile)).toBeNull()
    // ... until the publish, which brings the queue file back with the others.
    await publish()
    expect(await store.get(queueFile)).not.toBeNull()
    expect(await readVenueIndex(store, world.venuePublicId)).not.toBeNull()
  })
})
