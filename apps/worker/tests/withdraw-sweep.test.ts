// The guest files of a deleted venue whose own jobs were never queued (#819, D76): Postgres as
// restro_app, a local publish store in a temporary folder and the tick's real handler. The
// deletion here queues nothing, as when the queue was down; the tick withdraws the venue index,
// the table files and the song queue file (#1111), leaves the codes on the tables, and a second run finds the work done.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  LocalPublishStore,
  publishPutOptions,
  readTableTokenFile,
  readVenueIndex,
  songQueuePath,
  venueIndexBytes,
  venueIndexPath,
} from '@restro/assets'
import { JOB_NAMES, type NodeId, newId, type VenueId } from '@restro/core'
import { issueTableToken, listVenueTables, upsertPlaces } from '@restro/core/apply'
import { prepareDeletedVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { openCardPayment } from '@restro/core/service'
import type { Job } from 'pg-boss'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createPublishJobs } from '../src/jobs/publish'
import type { JobDefinition } from '../src/jobs/types'
import { writeTableTokenFiles } from '../src/publish/table-tokens'
import { deletedVenuesOf, withdrawDeletedVenues } from '../src/publish/withdraw-sweep'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
} from './database'
import { createFakeBarsy } from './fake-barsy'
import { createWorld, DEMO_BID, type World } from './world'

allowSlowSetup()

describe.skipIf(!hasDatabase)('the guest files of deleted venues, withdrawn again (#819)', () => {
  const fake = createFakeBarsy()
  let db: TestDatabase
  let world: World
  let root: string
  let store: LocalPublishStore
  let tick: JobDefinition

  const runTick = () =>
    tick.handler(
      [{ id: newId('jb'), name: tick.name, data: {} } as unknown as Job<object>],
      world.context,
    )
  const indexNow = () => readVenueIndex(store, world.venuePublicId)
  const queueNow = () => store.get(songQueuePath(world.venueId as VenueId))
  const files = (tokens: readonly string[]) =>
    Promise.all(tokens.map((token) => readTableTokenFile(store, token)))

  /** The venue as a guest finds it: its index, its song queue file and two tables with codes and files. */
  async function publishedVenue(): Promise<string[]> {
    const queueFile = songQueuePath(world.venueId as VenueId)
    await store.put(queueFile, new TextEncoder().encode('{}'), publishPutOptions(queueFile))
    const indexFile = venueIndexPath(world.venuePublicId)
    await store.put(
      indexFile,
      venueIndexBytes({
        venue_id: world.venueId as VenueId,
        menu_id: world.menuId as NodeId,
        slug: 'demo-club',
      }),
      publishPutOptions(indexFile),
    )
    await upsertPlaces(
      world.pool,
      seedAuthority(world.tenantId),
      world.integrationId,
      DEMO_BID,
      [
        { placeId: 'a1', placeNum: '1', salonName: 'Hall', isPublic: true },
        { placeId: 'a2', placeNum: '2', salonName: 'Hall', isPublic: true },
      ],
      { pagesOk: [true] },
    )
    const tokens: string[] = []
    for (const table of await listVenueTables(
      world.pool,
      seedCan('tables.see', world.tenantId, world.venueId),
    )) {
      const issued = await issueTableToken(
        world.pool,
        seedAuthority(world.tenantId),
        table.id,
        world.publicKeyText,
      )
      if (!issued.ok) throw new Error(issued.reason)
      tokens.push(issued.table.codeHash ?? '')
    }
    await writeTableTokenFiles(
      { pool: world.pool, store },
      { tenantId: world.tenantId, venueId: world.venueId, retired: [] },
    )
    expect(await indexNow()).toMatchObject({ venue_id: world.venueId })
    expect((await files(tokens)).every((file) => file !== null)).toBe(true)
    return tokens.sort()
  }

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
    root = await mkdtemp(path.join(tmpdir(), 'restro-worker-819-'))
    store = new LocalPublishStore({ rootDir: root })
    world = await createWorld(fake, { database: db })
    const found = createPublishJobs({
      publishStore: store,
      assetStore: { get: async () => null },
    }).find((job) => job.name === JOB_NAMES.publishWithdrawTick)
    if (found === undefined) throw new Error('no withdraw tick')
    tick = found
  })
  afterEach(async () => {
    await world.query('delete from restro.auth_organization where id = $1', [world.tenantId])
    await world.close()
    await rm(root, { recursive: true, force: true })
  })

  it('runs every hour; the worker also sends it at its start', () => {
    expect(tick.schedule).toEqual({ cron: '17 * * * *', tz: 'Europe/Sofia' })
  })

  it('leaves a live venue alone', async () => {
    const tokens = await publishedVenue()
    await runTick()
    expect(await indexNow()).toMatchObject({ venue_id: world.venueId })
    expect((await files(tokens)).every((file) => file !== null)).toBe(true)
    expect(await queueNow()).not.toBeNull()
    expect(await deletedVenuesOf(world.pool, world.tenantId)).toEqual([])
  })

  it('withdraws the index and table files of a deletion whose jobs were never queued', async () => {
    const tokens = await publishedVenue()
    // The deletion, with no job queued after it: the queue was down.
    const archived = await prepareDeletedVenue(world.pool, world.tenantId, world.venueId, {
      openCardPayment,
    })
    expect(archived.tableTokens).toEqual(tokens)
    expect(await indexNow()).not.toBeNull()

    // The sweep finds the codes on the tables again, the same names the deletion reported.
    expect(await deletedVenuesOf(world.pool, world.tenantId)).toEqual([
      { venueId: world.venueId, tableTokens: tokens },
    ])
    expect(await queueNow()).not.toBeNull()
    await runTick()
    expect(await indexNow()).toBeNull()
    expect(await files(tokens)).toEqual([null, null])
    // The song queue file holds guests' names: it goes too (#1111).
    expect(await queueNow()).toBeNull()
    // The codes were not retired: a restore brings the same files back (D76).
    const stored = await world.query<{ qr_code_hash: string }>(
      'select qr_code_hash from restro.tables where venue_id = $1',
      [world.venueId],
    )
    expect(stored.map((row) => row.qr_code_hash).sort()).toEqual(tokens)

    // A second run finds the work done.
    expect(
      await withdrawDeletedVenues({ pool: world.pool, store }).then((report) => ({
        ...report,
        venues: report.venues > 0,
      })),
    ).toEqual({
      venues: true,
      indexesRemoved: 0,
      tableFilesRemoved: 0,
      songQueuesRemoved: 0,
      failed: 0,
    })
  })

  it('leaves alone an index that names another venue', async () => {
    await publishedVenue()
    const file = venueIndexPath(world.venuePublicId)
    const other = newId('vn') as VenueId
    await store.put(
      file,
      venueIndexBytes({ venue_id: other, menu_id: newId('nd') as NodeId, slug: 'someone-else' }),
      publishPutOptions(file),
    )
    await prepareDeletedVenue(world.pool, world.tenantId, world.venueId, {
      openCardPayment,
    })
    await runTick()
    expect(await indexNow()).toMatchObject({ venue_id: other })
  })
})
