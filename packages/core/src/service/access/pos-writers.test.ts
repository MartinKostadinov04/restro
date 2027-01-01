// Every writer of the POS connections, of what a sync reports and of a job's runs, and every request
// that queues a job, refuses a call without its permission, by itself and whoever calls it (the
// permissions plan, §4): against Postgres as restro_app, generated cases for each writer. The lists
// below must name each of them, so a new writer in these files fails here until it has a case.
// `venue-writers.test.ts` does the same for a venue and the organisation.

import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type Authority, PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from '../../access'
import { seedAuthority } from '../../access/seed-authority'
import { signUpAuthority } from '../../access/sign-up'
import { type JobReason, systemAuthority } from '../../access/system-authority'
import {
  clearBarsyVenueChoices,
  mapBarsyVenue,
  setVenuePriceSource,
  upsertBarsyVenues,
  upsertPlaces,
} from '../../apply/barsy-venues'
import { failStuckJobRuns, finishJobRun, startJobRun } from '../../apply/job-runs'
import {
  type RequestOwedJobs,
  requestCatalogueUpload,
  requestConnectionCheck,
  requestSyncOfAll,
  requestVenueSync,
} from '../../apply/request-sync'
import {
  appendSourceRecords,
  createIntegration,
  removeIntegration,
  type UpdateIntegrationInput,
  updateIntegration,
} from '../../apply/sources'
import { storeCachedTree, updateSyncState } from '../../apply/sync-config'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { newId } from '../../ids'
import { prepareTenant, prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { EVERYWHERE, personWith, storedOf } from '../../testing/writer-cases'
import { writersOf } from '../../testing/writers'
import type { ServiceActor } from '../context'
import { organizationAuthority, placeAuthority } from './authority'

const FILES = ['barsy-venues', 'job-runs', 'request-sync', 'sources', 'sync-config', 'till-tables']
/** In these files, with their cases in `venue-writers.test.ts` and `place-writers.test.ts`. */
const ELSEWHERE = ['addVenueFromTillVenue', 'archiveEmptyZonesIn']
const SRC = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')

let world: ServiceWorld

interface Row {
  /** A connection, and the venue its POS venue `BID` is linked to. */
  readonly integrationId: string
  readonly venueId: string
  /** Another connection, whose POS venue `BID` is linked to none, and a venue by hand. */
  readonly spareId: string
  readonly byHandId: string
}
type Write = (by: Authority<'edit'>, row: Row) => Promise<unknown>

const BID = 1
/** A job insert would be invisible here: this stands for one, in the request's own transaction. */
const queues: RequestOwedJobs<unknown> = (queue) =>
  queue.executeSql(
    `update restro.integrations set name = $1
      where id = (select id from restro.integrations where removed_at is null order by id limit 1)`,
    [newId('jb')],
  )
const patch =
  (fields: UpdateIntegrationInput): Write =>
  (by, { integrationId }) =>
    updateIntegration(world.app, by, integrationId, fields)

/** What belongs to one venue, whose permission is held at that venue. */
const AT_A_VENUE = {
  setVenuePriceSource: [
    'venue_pos.rules',
    (by, { integrationId }) =>
      setVenuePriceSource(world.app, by, integrationId, BID, 'current_price'),
  ],
  requestVenueSync: [
    'venue_pos.now',
    (by, { integrationId, venueId }) =>
      requestVenueSync(world.app, by, { integrationId, venueId }, queues),
  ],
} as const satisfies Record<string, readonly [PermissionKey, Write]>

/** What belongs to the organisation. */
const IN_AN_ORGANIZATION = {
  createIntegration: [
    'pos.connect',
    (by) => createIntegration(world.app, by, { kind: 'barsy', host: 'pos-writers-new.test' }),
  ],
  'updateIntegration, its address': ['pos.connect', patch({ host: 'pos-writers-moved.test' })],
  'updateIntegration, its key': [
    'pos.connect',
    patch({ credentialsSealed: null, status: 'connected' }),
  ],
  'updateIntegration, its name': ['pos.edit', patch({ name: 'The main hall' })],
  'updateIntegration, its settings': ['pos.edit', patch({ config: { default_locale: 'bg' } })],
  removeIntegration: ['pos.remove', (by, { spareId }) => removeIntegration(world.app, by, spareId)],
  mapBarsyVenue: [
    'venues.create',
    (by, { spareId, byHandId }) => mapBarsyVenue(world.app, by, spareId, BID, byHandId),
  ],
  clearBarsyVenueChoices: [
    'pos.connect',
    (by, { integrationId }) => clearBarsyVenueChoices(world.app, by, integrationId),
  ],
  requestSyncOfAll: [
    'pos.sync_all',
    (by, { integrationId }) => requestSyncOfAll(world.app, by, integrationId, queues),
  ],
} as const satisfies Record<string, readonly [PermissionKey, Write]>

/** What no person writes, and the jobs that do. */
const BY_A_JOB = {
  upsertBarsyVenues: [
    ['sync'],
    (by, { integrationId }) =>
      upsertBarsyVenues(world.app, by, integrationId, [{ bid: 2, name: 'Terrace' }]),
  ],
  'upsertBarsyVenues, with nothing listed': [
    ['sync'],
    (by, { integrationId }) => upsertBarsyVenues(world.app, by, integrationId, []),
    { writesNothing: true },
  ],
  upsertPlaces: [
    ['sync'],
    (by, { integrationId }) =>
      upsertPlaces(
        world.app,
        by,
        integrationId,
        BID,
        [{ placeId: '7', placeNum: '7', salonName: 'Hall', isPublic: true }],
        { pagesOk: [true] },
      ),
  ],
  updateSyncState: [
    ['sync'],
    (by, { integrationId }) =>
      updateSyncState(world.app, by, integrationId, BID, { tree_hash: 'a'.repeat(64) }),
  ],
  storeCachedTree: [
    ['sync'],
    (by, { integrationId }) =>
      storeCachedTree(world.app, by, integrationId, BID, {
        fetched_at: '2026-12-31T10:00:00.000Z',
        categories: [],
      }),
  ],
  appendSourceRecords: [
    ['sync', 'catalogue_upload'],
    (by, { integrationId }) =>
      appendSourceRecords(world.app, by, integrationId, [
        { externalType: 'article', externalId: '1', scope: 'master', raw: '{}', payload: {} },
      ]),
  ],
  'updateIntegration, its state': [
    ['sync'],
    patch({ status: 'error', statusDetail: null, lastCheckedAt: new Date(0) }),
  ],
  'updateIntegration, its test catalogue': [
    ['catalogue_upload'],
    patch({ config: { sim_scenario: 'another' } }),
  ],
} as const satisfies Record<
  string,
  readonly [readonly JobReason[], Write, { readonly writesNothing: true }?]
>

/** Cases of their own, below. */
const ALONE = [
  'requestConnectionCheck',
  'requestCatalogueUpload',
  'startJobRun',
  'finishJobRun',
  'failStuckJobRuns',
]

const JOBS: readonly JobReason[] = [
  ...(['sync', 'catalogue_upload', 'stock', 'floor'] as const),
  ...(['upkeep', 'publish', 'telegram', 'purge'] as const),
]

/** Each kind of run, and the one job it belongs to. A connector names its own kinds: the sync's. */
const RUNS: Readonly<Record<string, JobReason>> = {
  barsy_full_pull: 'sync',
  places_read: 'sync',
  catalogue_upload: 'catalogue_upload',
  floor_read: 'floor',
  publish_menu: 'publish',
  publish_files: 'publish',
  purge_venue: 'purge',
  purge_tick: 'purge',
}

// It reads the types of the whole package: slow beside other test files.
it('has a case for every writer of these files that takes a proof', { timeout: 30_000 }, () => {
  const files = FILES.map((name) => `${SRC}apply/${name}.ts`)
  const writers = writersOf(SRC, 'apply/index.ts').filter(
    ({ name, file, proof }) => proof && files.includes(file) && !ELSEWHERE.includes(name),
  )
  const cases = [AT_A_VENUE, IN_AN_ORGANIZATION, BY_A_JOB].flatMap((group) => Object.keys(group))
  const named = new Set([...cases.map((name) => name.split(',')[0]), ...ALONE])
  expect(writers.map(({ name }) => name).sort()).toEqual([...named].sort())
})

describe.skipIf(!hasDatabase)('a writer of a POS connection called without its permission', () => {
  const refused = { name: 'ApplyError', code: 'not_allowed' }
  const LONG_AGO = new Date(Date.now() - 3_600_000)
  let stored: () => Promise<unknown>
  /** An organisation nobody here belongs to, with a connection and venues like the others. */
  let otherTenantId: string
  let there: Row
  let made = 0

  async function refuses(attempt: () => Promise<unknown>) {
    const before = await stored()
    await expect(attempt()).rejects.toMatchObject(refused)
    expect(await stored()).toEqual(before)
  }
  async function writes(attempt: () => Promise<unknown>) {
    const before = await stored()
    await attempt()
    expect(await stored()).not.toEqual(before)
  }
  /** A row of another organisation is not there for the writer: an error, or nothing written. */
  async function leavesAlone(attempt: () => Promise<unknown>) {
    const before = await stored()
    await attempt().catch(() => null)
    expect(await stored()).toEqual(before)
  }

  const at = (actor: ServiceActor, venueId: string, signedInAt = new Date()) =>
    placeAuthority({ tenantId: world.tenantId, venueId, actor, signedInAt })
  const everywhere = (actor: ServiceActor, signedInAt = new Date(), tenantId = world.tenantId) =>
    organizationAuthority({ tenantId, actor, signedInAt })
  const jobOf = (reason: JobReason, tenantId = world.tenantId) =>
    systemAuthority({ tenantId, reason }) as Authority<'edit'>
  const held = (key: PermissionKey) => [key, ...(PERMISSION_LIST[key].needs ?? [])]
  const OWN = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')
  const allBut = (...keys: readonly PermissionKey[]) => OWN.filter((key) => !keys.includes(key))

  /** Two connections and two venues of its own for each case, so no case meets another's writes. */
  async function rowOf(tenantId = world.tenantId): Promise<Row> {
    const { app, owner } = world
    const seed = seedAuthority(tenantId)
    const venue = async () =>
      (await prepareVenue(app, tenantId, { name: 'Bar', slug: testSlug('pos-writers') })).id
    const connection = async () => {
      made += 1
      const host = `pos-writers-${made}.test`
      const { id } = await createIntegration(app, seed, { kind: 'barsy', host })
      await upsertBarsyVenues(app, seed, id, [{ bid: BID, name: 'Bar' }])
      return id
    }
    const [integrationId, spareId] = [await connection(), await connection()]
    const [venueId, byHandId] = [await venue(), await venue()]
    await owner.query(
      'update restro.barsy_venues set venue_id = $1 where integration_id = $2 and bid = $3',
      [venueId, integrationId, BID],
    )
    return { integrationId, venueId, spareId, byHandId }
  }

  beforeAll(async () => {
    world = await openServiceWorld('pos-writers')
    otherTenantId = newId('tn')
    await prepareTenant(world.app, { tenantId: otherTenantId, name: 'Another organisation' })
    there = await rowOf(otherTenantId)
    stored = await storedOf(world, [world.tenantId, otherTenantId])
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  async function refusesEveryJob(write: Write, row: Row, but: readonly JobReason[] = []) {
    for (const reason of JOBS.filter((job) => !but.includes(job))) {
      await refuses(() => write(jobOf(reason), row))
    }
  }
  async function refusesEverybodyElse(write: Write, row: Row, by: typeof everywhere) {
    const nobody = await world.addUser('member')
    await refuses(() => write(by({ kind: 'user', userId: nobody, sessionId: 'ses-nobody' }), row))
  }

  describe.each(Object.entries(AT_A_VENUE))(
    '%s',
    (_name, [key, write]: readonly [PermissionKey, Write]) => {
      it('refuses somebody without it, whatever else they may do', async () => {
        const row = await rowOf()
        await refusesEverybodyElse(write, row, (actor) => at(actor, row.venueId))
        const others = await personWith(world, { [EVERYWHERE]: allBut(key) })
        await refuses(() => write(at(others, row.venueId), row))
      })

      it('refuses somebody who has it at another venue', async () => {
        const row = await rowOf()
        const theirs = await personWith(world, { [row.byHandId]: held(key) })
        await refuses(() => write(at(theirs, row.venueId), row))
      })

      it('refuses the authority of one venue on another', async () => {
        const row = await rowOf()
        const both = await personWith(world, { [EVERYWHERE]: held(key) })
        await refuses(() => write(at(both, row.byHandId), row))
      })

      it('leaves the venue of another organisation alone', async () => {
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        await leavesAlone(() => write(at(holder, there.venueId), there))
        const theirs = placeAuthority({
          ...{ tenantId: otherTenantId, venueId: there.venueId },
          ...{ actor: holder, signedInAt: new Date() },
        })
        await refuses(() => write(theirs, there))
      })

      it('refuses each of Restro’s own jobs', async () => {
        await refusesEveryJob(write, await rowOf())
      })

      it('asks for the password again where the permission does', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [row.venueId]: held(key) })
        const attempt = () => write(at(holder, row.venueId, LONG_AGO), row)
        await (PERMISSION_LIST[key].signIn === 'fresh' ? refuses : writes)(attempt)
      })

      it('writes for somebody who has it here', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [row.venueId]: held(key) })
        await writes(() => write(at(holder, row.venueId), row))
      })
    },
  )

  describe.each(Object.entries(IN_AN_ORGANIZATION))(
    '%s',
    (_name, [key, write]: readonly [PermissionKey, Write]) => {
      it('refuses somebody without it, whatever else they may do', async () => {
        const row = await rowOf()
        await refusesEverybodyElse(write, row, everywhere)
        const others = await personWith(world, { [EVERYWHERE]: allBut(key) })
        await refuses(() => write(everywhere(others), row))
      })

      it('refuses somebody whose role is at one venue alone', async () => {
        const row = await rowOf()
        const theirs = await personWith(world, { [row.venueId]: held(key) })
        await refuses(() => write(everywhere(theirs), row))
      })

      it('refuses the authority of one venue', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        await refuses(() => write(at(holder, row.venueId), row))
      })

      it('leaves another organisation alone', async () => {
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        // What makes a connection names none: it has no row of another organisation to reach for.
        if (_name !== 'createIntegration') await leavesAlone(() => write(everywhere(holder), there))
        await refuses(() => write(everywhere(holder, new Date(), otherTenantId), there))
      })

      it('refuses each of Restro’s own jobs', async () => {
        await refusesEveryJob(write, await rowOf())
      })

      it('refuses the proof of a sign-up', async () => {
        const row = await rowOf()
        await refuses(() => write(signUpAuthority(world.tenantId) as never, row))
      })

      it('asks for the password again where the permission does', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        const attempt = () => write(everywhere(holder, LONG_AGO), row)
        await (PERMISSION_LIST[key].signIn === 'fresh' ? refuses : writes)(attempt)
      })

      it('writes for somebody who has it', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        await writes(() => write(everywhere(holder), row))
      })
    },
  )

  describe('updateIntegration, its name and its address at once', () => {
    const write = patch({ name: 'The main hall', host: 'pos-writers-both.test' })

    it('needs both permissions', async () => {
      const row = await rowOf()
      for (const key of ['pos.edit', 'pos.connect'] as const) {
        const others = await personWith(world, { [EVERYWHERE]: allBut(key) })
        await refuses(() => write(everywhere(others), row))
      }
      const both = [...held('pos.edit'), ...held('pos.connect')]
      const holder = await personWith(world, { [EVERYWHERE]: both })
      await writes(() => write(everywhere(holder), row))
    })
  })

  describe('requestConnectionCheck', () => {
    const write: Write = (by, { integrationId }) =>
      requestConnectionCheck(world.app, by, integrationId, queues)

    it('refuses somebody with neither permission, or at one venue alone', async () => {
      const row = await rowOf()
      await refusesEverybodyElse(write, row, everywhere)
      const others = await personWith(world, { [EVERYWHERE]: allBut('pos.edit', 'pos.connect') })
      await refuses(() => write(everywhere(others), row))
      const both = [...held('pos.edit'), ...held('pos.connect')]
      const theirs = await personWith(world, { [row.venueId]: both })
      await refuses(() => write(everywhere(theirs), row))
      const holder = await personWith(world, { [EVERYWHERE]: both })
      await refuses(() => write(at(holder, row.venueId), row))
    })

    it('leaves another organisation alone', async () => {
      const holder = await personWith(world, { [EVERYWHERE]: held('pos.edit') })
      await leavesAlone(() => write(everywhere(holder), there))
      await refuses(() => write(everywhere(holder, new Date(), otherTenantId), there))
    })

    it('refuses each of Restro’s own jobs, and the proof of a sign-up', async () => {
      const row = await rowOf()
      await refusesEveryJob(write, row)
      await refuses(() => write(signUpAuthority(world.tenantId) as never, row))
    })

    it.each(['pos.edit', 'pos.connect'] as const)('queues for somebody with %s', async (key) => {
      const row = await rowOf()
      const holder = await personWith(world, { [EVERYWHERE]: held(key) })
      await writes(() => write(everywhere(holder), row))
    })
  })

  describe('requestCatalogueUpload', () => {
    const write: Write = (by, { venueId }) => requestCatalogueUpload(world.app, by, venueId, queues)
    const team = async (): Promise<ServiceActor> => {
      const userId = await world.addUser()
      await world.addOperator(userId)
      return { kind: 'operator', userId, sessionId: `ses-${userId}` }
    }

    it('refuses the organisation’s own people, an owner too', async () => {
      const row = await rowOf()
      const userId = await world.addUser('owner')
      const sessionId = `ses-${userId}`
      await refuses(() => write(at({ kind: 'user', userId, sessionId }, row.venueId), row))
      await refuses(() => write(at({ kind: 'operator', userId, sessionId }, row.venueId), row))
      const others = await personWith(world, { [EVERYWHERE]: OWN })
      await refuses(() => write(at(others, row.venueId), row))
    })

    it('refuses the authority of one venue on another', async () => {
      const row = await rowOf()
      const member = await team()
      await refuses(() => write(at(member, row.byHandId), row))
      await leavesAlone(() => write(at(member, there.venueId), there))
    })

    it('refuses each of Restro’s own jobs', async () => {
      await refusesEveryJob(write, await rowOf())
    })

    it('queues for somebody of Restro’s team', async () => {
      const row = await rowOf()
      const member = await team()
      await writes(() => write(at(member, row.venueId), row))
    })
  })

  describe.each(Object.entries(BY_A_JOB))(
    '%s',
    (_name, [jobs, write, more]: readonly [
      readonly JobReason[],
      Write,
      { readonly writesNothing: true }?,
    ]) => {
      it('refuses a person, whatever they may do', async () => {
        const row = await rowOf()
        const all = await personWith(world, { [EVERYWHERE]: OWN })
        await refuses(() => write(at(all, row.venueId), row))
        // A key of a connection's settings that is not a person's is its connecting, as before.
        if (!_name.startsWith('updateIntegration')) await refuses(() => write(everywhere(all), row))
        else {
          const others = await personWith(world, { [EVERYWHERE]: allBut('pos.connect') })
          await refuses(() => write(everywhere(others), row))
        }
      })

      it('refuses every job but its own, and the proof of a sign-up', async () => {
        const row = await rowOf()
        await refusesEveryJob(write, row, jobs)
        await refuses(() => write(signUpAuthority(world.tenantId) as never, row))
      })

      it('leaves another organisation alone', async () => {
        for (const job of jobs) await leavesAlone(() => write(jobOf(job), there))
      })

      it.each(jobs)('writes for the job %s', async (job) => {
        const row = await rowOf()
        const attempt = () => write(jobOf(job), row)
        await (more?.writesNothing ? leavesAlone : writes)(attempt)
      })
    },
  )

  describe('what a sync may say of its connection', () => {
    it.each<[string, UpdateIntegrationInput]>([
      ['its name', { name: 'Another name' }],
      ['its address', { host: 'pos-writers-elsewhere.test' }],
      ['its key', { credentialsSealed: null }],
      ['its settings', { config: { default_locale: 'bg' } }],
      ['its state with its address', { status: 'connected', host: 'pos-writers-elsewhere.test' }],
      [
        'its state with its test catalogue',
        { status: 'connected', config: { sim_scenario: 'other' } },
      ],
    ])('is not %s, and no other job says it either', async (_, fields) => {
      await refusesEveryJob(patch(fields), await rowOf())
    })
  })

  describe.each(Object.entries(RUNS))('a run of %s', (kind, job) => {
    const start: Write = (by, { integrationId }) =>
      startJobRun(world.app, by, { kind, integrationId })
    /** A run that was opened, and its closing. */
    const finish = async (row: Row) => {
      const opened = await startJobRun(world.app, jobOf(job, world.tenantId), {
        ...{ kind, integrationId: row.integrationId },
      })
      return (by: Authority<'edit'>) =>
        finishJobRun(world.app, by, opened.id, { status: 'completed' })
    }

    it('refuses a person, whatever they may do', async () => {
      const row = await rowOf()
      const all = await personWith(world, { [EVERYWHERE]: OWN })
      const close = await finish(row)
      for (const by of [everywhere(all), at(all, row.venueId)]) {
        await refuses(() => start(by, row))
        await refuses(() => close(by))
      }
    })

    it(`is opened and closed by the job ${job}, and by no other`, async () => {
      const row = await rowOf()
      const close = await finish(row)
      await refusesEveryJob(start, row, [job])
      await refusesEveryJob(close, row, [job])
      await refuses(() => start(signUpAuthority(world.tenantId) as never, row))
      await writes(() => start(jobOf(job), row))
      await writes(() => close(jobOf(job)))
    })

    it('leaves the run of another organisation alone', async () => {
      const close = await finish(await rowOf())
      await leavesAlone(() => close(jobOf(job, otherTenantId)))
    })

    it('refuses the job at one venue for another', async () => {
      const row = await rowOf()
      const byVenue = seedAuthority(world.tenantId, 'edit', { venueId: row.byHandId })
      const attempt = () =>
        startJobRun(world.app, byVenue, {
          ...{ kind, integrationId: row.integrationId, venueId: row.venueId },
        })
      await refuses(attempt)
    })
  })

  it('opens no run that a person’s own upload keeps', async () => {
    const row = await rowOf()
    await refusesEveryJob(
      (by, { integrationId }) => startJobRun(world.app, by, { kind: 'enrichment', integrationId }),
      row,
    )
  })

  describe('failStuckJobRuns', () => {
    const write: Write = (by) => failStuckJobRuns(world.app, by as never, new Date())
    const leftOpen = async () => {
      const row = await rowOf()
      await startJobRun(world.app, jobOf('sync'), {
        ...{ kind: 'places_read', integrationId: row.integrationId, startedAt: new Date(0) },
      })
      return row
    }

    it('refuses a person, and every job but the upkeep', async () => {
      const row = await leftOpen()
      const all = await personWith(world, { [EVERYWHERE]: OWN })
      await refuses(() => write(everywhere(all), row))
      await refusesEveryJob(write, row, ['upkeep'])
      await refuses(() => write(signUpAuthority(world.tenantId) as never, row))
    })

    it('closes the runs of its own organisation alone', async () => {
      const row = await leftOpen()
      await leavesAlone(() => write(jobOf('upkeep', otherTenantId), row))
      await writes(() => write(jobOf('upkeep'), row))
    })
  })
})
