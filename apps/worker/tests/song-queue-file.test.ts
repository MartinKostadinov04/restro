// The queue the guests read (#525), end to end on Postgres as the `restro_app` role, with a local
// publish store and the real `publish-song-queue` job: **a change to the queue reaches the file**.
//
// What is proved here, beside the property test in
// `packages/core/src/service/songs/queue-file.test.ts` (which proves what the file may ever hold):
//
// 1. **The path from the command to the published file.** A guest's ask through `applyService`
//    (rule 1), then the job's own handler, and the file on the store lists the request with its
//    place. The same for the DJ's mark and for the worker's own release: the night's release pass
//    queues `publish-song-queue` itself, in the command's transaction, and running what it queued
//    takes the released request out of the file.
// 2. **Nothing of the backend is in the bytes** (rule 3): not the tenant id, not the asking guest's
//    session hash, not the music service's own id of the song, not an amount.
// 3. **The file is put only when its bytes differ**, so the queue of a busy room is written once per
//    change and not once per read.
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { LocalPublishStore, songQueuePath } from '@restro/assets'
import {
  JOB_NAMES,
  newId,
  SONG_QUEUE_MERGE_SECONDS,
  SongQueueFileSchema,
  type VenueId,
} from '@restro/core'
import {
  prepareDeletedVenue,
  prepareModules,
  prepareOpenedModules,
  prepareTenant,
  prepareVenue,
} from '@restro/core/prepare-venue'
import {
  applyService,
  forbiddenPaths,
  openCardPayment,
  type ServiceCommand,
  type ServiceContext,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import type { Job } from 'pg-boss'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openHoursAround } from '../../../packages/core/src/testing/open-hours'
import { WorkerStatus } from '../src/health'
import { createPublishJobs } from '../src/jobs/publish'
import { releaseExpiredSongs } from '../src/jobs/song-nights'
import type { JobDefinition, JobQueue, WorkerContext } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

/** What one request costs: 5.00 in the venue's currency, as an integer (rule 8). */
const PRICE_MINOR = 500

describe.skipIf(!hasDatabase)("the venue's song queue file (q/<venue id>.json)", () => {
  let db: TestDatabase
  let pool: DbPool
  let root: string
  let store: LocalPublishStore
  let jobs: Map<string, JobDefinition>
  let context: WorkerContext
  let log: Awaited<ReturnType<typeof createLogger>>
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let venueId: VenueId
  const sent: { name: string; options: Record<string, unknown> }[] = []
  const queue: JobQueue = {
    async send(name, _data, options) {
      sent.push({ name, options: (options ?? {}) as Record<string, unknown> })
      return randomUUID()
    },
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const staff = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: new Date(),
    via: 'tonight',
  })
  const guest = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
  })

  async function apply(command: ServiceCommand, where: ServiceContext = staff()) {
    const { result } = await applyService(pool, command, where)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code}`)
    }
    return result
  }

  /** One song in our own catalogue (SR-2 writes these; here they are seeded). */
  async function addSong(title: string, artist: string): Promise<string> {
    const id = newId('sg')
    await query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, $3, $4, 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`, title, artist],
    )
    return id
  }

  /**
   * The guest's card confirmed, as the payment job writes it down: a paid song is in the file from
   * this moment and not from the ask (D207). No provider is called; the reading is written by hand.
   */
  async function confirmCard(songRequestId: string) {
    const worker: ServiceContext = {
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `payment-${randomUUID()}`,
    }
    const [payment] = await query<{ id: string; currency: string }>(
      'select id, currency from restro.payments where song_request_id = $1',
      [songRequestId],
    )
    const ref = `sim_${newId('pa').slice(3)}`
    await apply(
      {
        type: 'songs.hold_created',
        paymentId: payment?.id,
        providerPaymentRef: ref,
        formValues: { clientSecret: 'sim-secret' },
      } as unknown as ServiceCommand,
      worker,
    )
    await apply(
      {
        type: 'songs.hold_checked',
        paymentId: payment?.id,
        reading: {
          ref,
          status: 'held',
          needsGuestAction: false,
          currency: payment?.currency,
          amountMinor: PRICE_MINOR,
          heldMinor: PRICE_MINOR,
          capturedMinor: 0,
          captureBefore: null,
          threeDs: null,
          authorisationCode: null,
          cardKey: null,
        },
      } as unknown as ServiceCommand,
      worker,
    )
  }

  /** A guest's paid ask, its card confirmed: the hash of their session is all that is stored of them. */
  async function ask(title: string, artist: string, guestName?: string) {
    const songId = await addSong(title, artist)
    const sessionHash = randomUUID().replaceAll('-', '').padEnd(64, '0')
    const result = await apply(
      {
        type: 'song_request.ask',
        seenMinor: PRICE_MINOR,
        actionId: randomUUID(),
        sessionHash,
        songId,
        handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'a'),
        ...(guestName === undefined ? {} : { guestName }),
      } as unknown as ServiceCommand,
      guest(),
    )
    const songRequestId = (result as { details: Record<string, unknown> }).details
      .songRequestId as string
    await confirmCard(songRequestId)
    return { songRequestId, sessionHash, songId, providerRef: `ref-${songId}` }
  }

  /** Runs the real `publish-song-queue` handler for this venue, as this test's tenant by default. */
  async function runQueueJob(asTenant: string = tenantId) {
    const job = jobs.get(JOB_NAMES.publishSongQueue)
    if (!job) throw new Error('no publish-song-queue job')
    const item = {
      id: newId('jb'),
      name: JOB_NAMES.publishSongQueue,
      data: { tenantId: asTenant, venueId },
      signal: new AbortController().signal,
      retryCount: 0,
    } as unknown as Job<object>
    await job.handler([item], context)
  }

  const filePath = () => path.join(root, songQueuePath(venueId))
  /** The file as the guests read it: parsed with the real schema, which is strict at both levels. */
  const published = async () =>
    SongQueueFileSchema.parse(JSON.parse(await readFile(filePath(), 'utf8')))

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-song-queue', max: 4 })
    root = await mkdtemp(path.join(tmpdir(), 'restro-worker-song-queue-'))
    store = new LocalPublishStore({ rootDir: root })
    log = await createLogger({ level: 'warn', pretty: false, destination: { write: () => {} } })
    jobs = new Map(
      createPublishJobs({ publishStore: store, assetStore: { get: async () => null } }).map(
        (job) => [job.name, job],
      ),
    )
    context = {
      pool,
      log,
      workerId: 'song-queue-tests',
      version: '0.0.0-test',
      now: () => new Date(),
      status: new WorkerStatus(),
      queue,
    }

    await prepareTenant(pool, { tenantId, name: 'Song club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Song club', $2)`,
      [tenantId, `songs-${newId('tn').slice(3, 11)}`],
    )
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Test owner',
      `${ownerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Клуб Нощ',
      slug: testSlug('song-queue'),
    })
    venueId = venue.id as VenueId
    // The night must not end under the test: the venue's day ends well away from the clock (#1495).
    await query('update restro.venues set service_day_ends_at = $2 where id = $1', [
      venueId,
      openHoursAround(new Date(), 'Europe/Sofia').serviceDayEndsAt,
    ])
    // A venue starts with no access to song requests (D155, D210): it is given, then switched on.
    await prepareOpenedModules(pool, tenantId, { venueId, opened: { song_requests: true } })
    await prepareModules(pool, tenantId, { venueId, modules: { song_requests: true } })
    // A paid ask needs a connected account to write its payment row against; no provider is called
    // in this test (rule 7), so the account is only a row.
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', '{"cardPayments":true}'::jsonb, now(),
               'restro', 'system', 'test-seed')`,
      [tenantId, venueId, `acct-${newId('pa').slice(3)}`],
    )
    await apply({
      type: 'song_prices.set',
      requestMinor: PRICE_MINOR,
      greetingMinor: null,
    } as unknown as ServiceCommand)
    await apply({
      type: 'song_settings.set',
      requestsOn: true,
      showGuestNames: true,
      greetingsOn: false,
      releaseMinutes: 90,
      sameSongMinutes: 0,
    } as unknown as ServiceCommand)
    await apply({ type: 'songs.open_door' } as ServiceCommand)
    // A set of one: the first ask goes to the DJ, every later one waits behind it.
    await apply({
      type: 'songs.set_awaiting_size',
      awaitingSetSize: 1,
    } as unknown as ServiceCommand)
  }, SETUP_TIMEOUT_MS)

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('is an empty queue for a night nobody has asked on', async () => {
    await runQueueJob()
    const file = await published()
    expect(file).toMatchObject({ venue_id: venueId, with_dj: [], waiting: [], waiting_total: 0 })
    expect(file.service_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it("carries a guest's ask to the file, with their place and nothing of the backend in it", async () => {
    const first = await ask('Dancing Queen', 'ABBA', 'Мартин')
    const second = await ask('Take On Me', 'a-ha')
    await runQueueJob()
    const file = await published()
    // The set of one holds the first ask; the second waits behind it, and is first in the queue.
    expect(file.with_dj.map((entry) => entry.title)).toEqual(['Dancing Queen'])
    expect(file.with_dj[0]).toMatchObject({ id: first.songRequestId, place: null, name: 'Мартин' })
    expect(file.waiting).toHaveLength(1)
    expect(file.waiting[0]).toMatchObject({ id: second.songRequestId, place: 1, name: null })
    expect(file.waiting_total).toBe(1)

    // Six opaque values: a byte search finds one anywhere, even inside a longer string, and a value
    // this long cannot turn up in a random id by chance.
    const bytes = await readFile(filePath(), 'utf8')
    for (const secret of [
      tenantId,
      first.sessionHash,
      second.sessionHash,
      first.songId,
      second.songId,
      first.providerRef,
    ]) {
      expect(bytes, secret).not.toContain(secret)
    }
    // The amount is a short number, so the byte search would fire on any id that holds "500". It is
    // looked for as the publisher looks for it before it writes: by equality, with the path reported.
    expect(forbiddenPaths(file, new Set([String(PRICE_MINOR)]))).toEqual([])
    // `forbiddenPaths` walks strings only. The strict schema is what keeps an amount out of the file;
    // this says it out loud for a number.
    const numbers: number[] = []
    const collect = (member: unknown): void => {
      if (typeof member === 'number') numbers.push(member)
      else if (Array.isArray(member)) member.forEach(collect)
      else if (typeof member === 'object' && member !== null) Object.values(member).forEach(collect)
    }
    collect(file)
    expect(numbers).not.toContain(PRICE_MINOR)
  })

  it('is put only when its bytes differ', async () => {
    const before = await readFile(filePath(), 'utf8')
    await runQueueJob()
    expect(await readFile(filePath(), 'utf8')).toBe(before)
    // A new ask changes the queue, so the file changes with it.
    await ask('Blue Monday', 'New Order')
    await runQueueJob()
    const after = await published()
    expect(after.waiting_total).toBe(2)
    expect(after.waiting.map((entry) => entry.place)).toEqual([1, 2])
  })

  it("queues its own job from the night's release pass, and the release empties the file", async () => {
    sent.length = 0
    // The ninety minutes have run out on everything still waiting (row 1.22).
    await query(
      `update restro.song_requests set release_by = now() - interval '1 minute'
        where venue_id = $1 and settled_at is null and status = 'waiting'`,
      [venueId],
    )
    const released = await releaseExpiredSongs(pool, new Date(), log, queue)
    expect(released).toBeGreaterThan(0)
    // The file's own job rode in the command's transaction, keyed and grouped by the venue, and
    // waits out the merge window so a room's releases are one write (#525).
    const file = sent.filter((job) => job.name === JOB_NAMES.publishSongQueue)
    expect(file.length).toBeGreaterThan(0)
    expect(file[0]?.options).toMatchObject({
      singletonKey: venueId,
      group: { id: venueId },
      startAfter: SONG_QUEUE_MERGE_SECONDS,
    })
    // Running what it queued takes the released requests out of the room's list.
    await runQueueJob()
    const published_ = await published()
    expect(published_.waiting).toEqual([])
    expect(published_.waiting_total).toBe(0)
    // The request with the DJ is not touched by the ninety minutes: it is his to mark.
    expect(published_.with_dj).toHaveLength(1)
  })

  it("takes a guest's name off the public file when the venue turns names off (D171, #529)", async () => {
    // Names on, and a request with the DJ that carries one: the room can read it.
    expect((await published()).with_dj[0]?.name).toBe('Мартин')
    expect(await readFile(filePath(), 'utf8')).toContain('Мартин')

    // The settings save queues the file's job in its own transaction (the outbox, #592) ...
    let queued = 0
    const { result } = await applyService(
      pool,
      { type: 'song_settings.set', showGuestNames: false } as unknown as ServiceCommand,
      staff(),
      {
        queueJobs: async () => {
          queued += 1
        },
      },
    )
    expect(result.status).toBe('accepted')
    expect(queued).toBe(1)

    // ... and what the job writes has no name in it, for anyone: the venue withdrew its half.
    await runQueueJob()
    const file = await published()
    expect(file.with_dj).toHaveLength(1)
    expect(file.with_dj[0]?.name).toBeNull()
    expect(await readFile(filePath(), 'utf8')).not.toContain('Мартин')

    // Names back on: the guest's own choice is still there to publish (his half never moved).
    await apply({ type: 'song_settings.set', showGuestNames: true } as unknown as ServiceCommand)
    await runQueueJob()
    expect((await published()).with_dj[0]?.name).toBe('Мартин')
  })

  it('publishes an empty queue when the module is switched off, requests still on (#1026)', async () => {
    const [settings] = await query<{ requests_on: boolean }>(
      'select requests_on from restro.song_settings where venue_id = $1',
      [venueId],
    )
    expect(settings?.requests_on).toBe(true)
    expect(await readFile(filePath(), 'utf8')).toContain('Мартин')

    await prepareModules(pool, tenantId, { venueId, modules: { song_requests: false } })
    await runQueueJob()
    expect(await readFile(filePath(), 'utf8')).not.toContain('Мартин')
    expect(await published()).toMatchObject({ with_dj: [], waiting: [], waiting_total: 0 })

    // On again: the request was only hidden, so it comes back with its name.
    await prepareModules(pool, tenantId, { venueId, modules: { song_requests: true } })
    await runQueueJob()
    expect((await published()).with_dj[0]?.name).toBe('Мартин')
  })

  it('publishes an empty queue when the venue stops taking requests (D171, #529)', async () => {
    await apply({ type: 'song_settings.set', requestsOn: false } as unknown as ServiceCommand)
    await runQueueJob()
    expect(await published()).toMatchObject({ with_dj: [], waiting: [], waiting_total: 0 })
  })

  it("removes a deleted venue's file, names and all, and only for the venue's own tenant (#1111)", async () => {
    await apply({ type: 'song_settings.set', requestsOn: true } as unknown as ServiceCommand)
    await runQueueJob()
    expect(await readFile(filePath(), 'utf8')).toContain('Мартин')

    // A job naming this venue under another tenant finds no venue: the file is not its to remove.
    await runQueueJob(newId('tn'))
    expect(await readFile(filePath(), 'utf8')).toContain('Мартин')

    // While a guest's card is still held for a song the venue can't be deleted (#1290), so the
    // payments of the tests before end first.
    await expect(prepareDeletedVenue(pool, tenantId, venueId, { openCardPayment })).rejects.toThrow(
      'song_request',
    )
    await query(
      `update restro.payments set state = 'released', settled_at = now()
        where venue_id = $1 and settled_at is null`,
      [venueId],
    )

    // Deleted (archived, D76): the delete action queues this job, and the file goes.
    await prepareDeletedVenue(pool, tenantId, venueId, { openCardPayment })
    await runQueueJob()
    expect(await store.get(songQueuePath(venueId))).toBeNull()
    // Run again (the night's sweep queues it too): nothing is written back.
    await runQueueJob()
    expect(await store.get(songQueuePath(venueId))).toBeNull()
  })
})
