// Every writer of a venue's life, modules, guest services and publishing rules, and of the
// organisation, refuses a call without its permission, by itself and whoever calls it (the permissions plan, §4): against
// Postgres as restro_app, generated cases for each writer. The lists below must name each of them,
// so a new writer in these files fails here until it has a case. `place-writers.test.ts` does the
// same for what is inside a venue, `settings-writers.test.ts` for the settings of its services.

import { fileURLToPath } from 'node:url'
import { withTenantWrite } from '@restro/db/write'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  type Authority,
  type Can,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type VenueKey,
} from '../../access'
import { ACTION_SIGN_IN } from '../../access/action-sign-in'
import { seedAuthority, seedCan } from '../../access/seed-authority'
import { signUpAuthority } from '../../access/sign-up'
import { type JobReason, systemAuthority } from '../../access/system-authority'
import { addVenueFromTillVenue, upsertBarsyVenues } from '../../apply/barsy-venues'
import { setGuestFeatures } from '../../apply/guest-features'
import { setModules, setOpenedModules } from '../../apply/modules'
import {
  recordOrganizationSlug,
  renameTenant,
  setOrganizationSystems,
} from '../../apply/organization'
import {
  provisionMenu,
  provisionMenuIn,
  provisionTenant,
  provisionVenue,
  provisionVenueIn,
  renameVenueSlug,
} from '../../apply/provision'
import { createIntegration } from '../../apply/sources'
import { hasDatabase, testSlug } from '../../apply/test-database'
import {
  archiveVenue,
  renameVenue,
  restoreVenue,
  unpublishVenue,
} from '../../apply/venue-lifecycle'
import {
  pauseAfterReturnIn,
  setVenueAutoPublishPaused,
  setVenuePublishRules,
  setVenueSyncSettings,
} from '../../apply/venue-publish-rules'
import { newId } from '../../ids'
import { prepareMenu, prepareTenant, prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { EVERYWHERE, personWith, storedOf } from '../../testing/writer-cases'
import { writersOf } from '../../testing/writers'
import { DEFAULT_GUEST_FEATURES } from '../../theme'
import type { ServiceActor } from '../context'
import { organizationAuthority, placeAuthority } from './authority'

const FILES = [
  ...['venue-lifecycle', 'modules', 'guest-features', 'organization', 'provision'],
  'venue-publish-rules',
]
/** In a file whose other writers have their turn later. */
const ONE_BY_ONE = ['addVenueFromTillVenue']
const SRC = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')

let world: ServiceWorld

interface Row {
  readonly venueId: string
  /** A till venue that is no venue of ours yet. */
  readonly till: { readonly integrationId: string; readonly bid: number }
}
type Write = (by: Authority<'edit'>, row: Row) => Promise<unknown>

/** A writer of one venue, whose permission is held at that venue. */
const AT_A_VENUE = {
  renameVenue: ['venue.name', (by, { venueId }) => renameVenue(world.app, by, venueId, 'Bar Nova')],
  renameVenueSlug: [
    'venue.name',
    (by, { venueId }) => renameVenueSlug(world.app, by, venueId, testSlug('writers-new')),
  ],
  unpublishVenue: ['venue.offline', (by, { venueId }) => unpublishVenue(world.app, by, venueId)],
  setModules: [
    'venue.modules',
    (by, { venueId }) => setModules(world.app, by, { venueId, modules: { ordering: false } }),
  ],
  setGuestFeatures: [
    'venue.features',
    (by, { venueId }) =>
      setGuestFeatures(world.app, by, {
        venueId,
        features: { ...DEFAULT_GUEST_FEATURES, filters: !DEFAULT_GUEST_FEATURES.filters },
      }),
  ],
  setVenuePublishRules: [
    'publish.auto',
    (by, { venueId }) =>
      setVenuePublishRules(world.app, by, { venueId, rules: { after_sync: 'manual' } }),
  ],
  setVenueAutoPublishPaused: [
    'publish.auto',
    (by, { venueId }) => setVenueAutoPublishPaused(world.app, by, venueId, true),
  ],
  setVenueSyncSettings: [
    'venue_pos.rules',
    (by, { venueId }) =>
      setVenueSyncSettings(world.app, by, {
        venueId,
        sync: { mode: 'manual', incremental_minutes: 15, full_pull_time: '04:00' },
      }),
  ],
} as const satisfies Record<string, readonly [PermissionKey, Write]>

interface More {
  /** The venue it works on is a deleted one, or has no menu yet. */
  readonly deleted?: true
  readonly noMenu?: true
  readonly signIn?: 'own'
  /** It writes the organisation itself and names no venue. */
  readonly noVenue?: true
  /** The one job that writes it too. */
  readonly job?: JobReason
}

const aNewVenue = () => ({ name: 'Bar', slug: testSlug('writers-made') })

/** A writer whose permission is held for the whole organisation. */
const IN_AN_ORGANIZATION = {
  archiveVenue: [
    'owner.venue_delete',
    (by, { venueId }) =>
      archiveVenue(world.app, by, venueId, { openCardPayment: () => Promise.resolve(null) }),
  ],
  restoreVenue: [
    'owner.venue_delete',
    (by, { venueId }) => restoreVenue(world.app, by, venueId),
    // Brought back from deleted, and without the password asked again.
    { deleted: true, signIn: ACTION_SIGN_IN['venue.restore'].signIn },
  ],
  recordOrganizationSlug: [
    'owner.rename',
    (by) => recordOrganizationSlug(world.app, by, testSlug('writers-before')),
    { noVenue: true },
  ],
  renameTenant: [
    'owner.rename',
    (by) => renameTenant(world.app, by, 'Night group'),
    { noVenue: true },
  ],
  setOrganizationSystems: [
    'pos.connect',
    (by) => setOrganizationSystems(world.app, by, ['barsy', 'sim']),
    { noVenue: true },
  ],
  provisionVenue: [
    'venues.create',
    (by) => provisionVenue(world.app, by, aNewVenue()),
    { noVenue: true },
  ],
  provisionVenueIn: [
    'venues.create',
    (by) => withTenantWrite(world.app, by.tenantId, (tx) => provisionVenueIn(tx, by, aNewVenue())),
    { noVenue: true },
  ],
  provisionMenu: [
    'venues.create',
    (by, { venueId }) => provisionMenu(world.app, by, venueId),
    { noMenu: true, job: 'catalogue_upload' },
  ],
  provisionMenuIn: [
    'venues.create',
    (by, { venueId }) =>
      withTenantWrite(world.app, by.tenantId, (tx) => provisionMenuIn(tx, by, venueId)),
    { noMenu: true, job: 'catalogue_upload' },
  ],
  addVenueFromTillVenue: [
    'venues.create',
    (by, { till }) =>
      addVenueFromTillVenue(world.app, by, till.integrationId, till.bid, aNewVenue()),
    { noVenue: true },
  ],
} as const satisfies Record<string, readonly [PermissionKey, Write, More?]>

/** They have cases of their own below: the sign-up's proof, and the proof a return hands on. */
const ALONE = ['provisionTenant', 'pauseAfterReturnIn']

/** Restro's team alone. */
const RESTRO = {
  setOpenedModules: [
    'restro.module_open',
    (by, { venueId }) => setOpenedModules(world.app, by, { venueId, opened: { ordering: false } }),
  ],
} as const satisfies Record<string, readonly [PermissionKey, Write]>

const JOBS: readonly JobReason[] = [
  'sync',
  'catalogue_upload',
  'stock',
  'floor',
  'upkeep',
  'publish',
  'telegram',
  'purge',
]

// It reads the types of the whole package: slow beside other test files.
it('has a case for every writer of these files that takes a proof', { timeout: 30_000 }, () => {
  const files = FILES.map((name) => `${SRC}apply/${name}.ts`)
  const writers = writersOf(SRC, 'apply/index.ts').filter(
    ({ name, file, proof }) => proof && (files.includes(file) || ONE_BY_ONE.includes(name)),
  )
  expect(writers.map(({ name }) => name).sort()).toEqual(
    [
      ...[AT_A_VENUE, IN_AN_ORGANIZATION, RESTRO].flatMap((group) => Object.keys(group)),
      ...ALONE,
    ].sort(),
  )
})

describe.skipIf(!hasDatabase)('a writer of a venue called without its permission', () => {
  const refused = { name: 'ApplyError', code: 'not_allowed' }
  const LONG_AGO = new Date(Date.now() - 3_600_000)
  let stored: () => Promise<unknown>
  /** An organisation nobody here belongs to, and its venue. */
  let otherTenantId: string
  let otherVenueId: string
  let integrationId: string
  let lastBid = 0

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

  const at = (actor: ServiceActor, venueId: string, signedInAt = new Date()) =>
    placeAuthority({ tenantId: world.tenantId, venueId, actor, signedInAt })
  const everywhere = (actor: ServiceActor, signedInAt = new Date()) =>
    organizationAuthority({ tenantId: world.tenantId, actor, signedInAt })
  const held = (key: PermissionKey) => [key, ...(PERMISSION_LIST[key].needs ?? [])]
  const allBut = (key: PermissionKey) =>
    PERMISSION_KEYS.filter((other) => other !== key && PERMISSION_LIST[other].place !== 'restro')

  /** A venue of its own for each case, with its menu, so no case meets another's writes. */
  async function venue({ deleted, noMenu }: More = {}): Promise<Row> {
    const { app, tenantId } = world
    const made = await prepareVenue(app, tenantId, { name: 'Bar', slug: testSlug('writers') })
    if (!noMenu) await prepareMenu(app, tenantId, made.id)
    lastBid += 1
    const till = { integrationId, bid: lastBid }
    await upsertBarsyVenues(app, seedAuthority(tenantId), integrationId, [
      { bid: till.bid, name: 'Bar' },
    ])
    const on = { ordering: true, reservations: true, song_requests: true }
    await world.owner.query(
      `update restro.venues set settings = settings || jsonb_build_object('modules', $2::jsonb,
         'modules_opened', $2::jsonb) where id = $1`,
      [made.id, JSON.stringify(on)],
    )
    if (deleted) {
      const none = { openCardPayment: () => Promise.resolve(null) }
      await archiveVenue(app, seedAuthority(tenantId), made.id, none)
    }
    return { venueId: made.id, till }
  }

  beforeAll(async () => {
    world = await openServiceWorld('venue-writers')
    otherTenantId = newId('tn')
    await prepareTenant(world.app, { tenantId: otherTenantId, name: 'Another organisation' })
    // As Better Auth keeps it: the address name is written only for an organisation that has one.
    await world.owner.query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Another organisation', $2)`,
      [otherTenantId, testSlug('writers-another')],
    )
    const other = { name: 'Bar', slug: testSlug('writers-other') }
    otherVenueId = (await prepareVenue(world.app, otherTenantId, other)).id
    const instance = { kind: 'barsy', host: 'venue-writers.test' } as const
    integrationId = (await createIntegration(world.app, seedAuthority(world.tenantId), instance)).id
    stored = await storedOf(world, [world.tenantId, otherTenantId])
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  async function refusesEveryJob(write: Write, row: Row, but: readonly string[] = []) {
    const { tenantId } = world
    for (const reason of JOBS.filter((job) => !but.includes(job))) {
      const job = systemAuthority({ tenantId, reason }) as Authority<'edit'>
      await refuses(() => write(job, row))
    }
  }
  const rowThere = (): Row => ({ venueId: otherVenueId, till: { integrationId, bid: lastBid } })
  /** A venue of an organisation the authority is not for: not there at all, or refused. */
  async function leavesAnotherOrganizationAlone(write: Write, by: Authority<'edit'>) {
    const before = await stored()
    await expect(write(by, rowThere())).rejects.toThrow()
    expect(await stored()).toEqual(before)
  }

  describe.each(Object.entries(AT_A_VENUE))(
    '%s',
    (_name, [key, write]: readonly [PermissionKey, Write]) => {
      it('refuses somebody without it, whatever else they may do', async () => {
        const row = await venue()
        const nobody = await world.addUser('member')
        await refuses(() =>
          write(at({ kind: 'user', userId: nobody, sessionId: 'ses-nobody' }, row.venueId), row),
        )
        const others = await personWith(world, { [EVERYWHERE]: allBut(key) })
        await refuses(() => write(at(others, row.venueId), row))
      })

      it('refuses somebody who has it at another venue', async () => {
        const [row, other] = [await venue(), await venue()]
        const theirs = await personWith(world, { [other.venueId]: held(key) })
        await refuses(() => write(at(theirs, row.venueId), row))
      })

      it('refuses the authority of one venue on another', async () => {
        const [row, other] = [await venue(), await venue()]
        const both = await personWith(world, { [EVERYWHERE]: held(key) })
        await refuses(() => write(at(both, other.venueId), row))
      })

      it('leaves the venue of another organisation alone', async () => {
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        await leavesAnotherOrganizationAlone(write, at(holder, otherVenueId))
      })

      it('refuses each of Restro’s own jobs', async () => {
        await refusesEveryJob(write, await venue())
      })

      it('asks for the password again where the permission does', async () => {
        const row = await venue()
        const holder = await personWith(world, { [row.venueId]: held(key) })
        const attempt = () => write(at(holder, row.venueId, LONG_AGO), row)
        await (PERMISSION_LIST[key].signIn === 'fresh' ? refuses : writes)(attempt)
      })

      it('writes for somebody who has it here', async () => {
        const row = await venue()
        const holder = await personWith(world, { [row.venueId]: held(key) })
        await writes(() => write(at(holder, row.venueId), row))
      })
    },
  )

  describe('resuming automatic publishing', () => {
    const resume: Write = (by, { venueId }) =>
      setVenueAutoPublishPaused(world.app, by, venueId, false)
    const publishJob = (tenantId: string) => systemAuthority({ tenantId, reason: 'publish' })
    const paused = async () => {
      const row = await venue()
      await setVenueAutoPublishPaused(world.app, seedAuthority(world.tenantId), row.venueId, true)
      return row
    }

    it('is open to the job that publishes, which may not pause', async () => {
      const row = await paused()
      await refusesEveryJob(resume, row, ['publish'])
      await writes(() => resume(publishJob(world.tenantId) as never, row))
      const pause = () =>
        setVenueAutoPublishPaused(world.app, publishJob(world.tenantId), row.venueId, true)
      await refuses(pause)
    })

    it('leaves the venue of another organisation to that one’s job', async () => {
      await leavesAnotherOrganizationAlone(resume, publishJob(world.tenantId) as never)
    })

    it('refuses somebody without the permission', async () => {
      const row = await paused()
      const others = await personWith(world, { [EVERYWHERE]: allBut('publish.auto') })
      await refuses(() => resume(at(others, row.venueId), row))
    })
  })

  describe('pauseAfterReturnIn', () => {
    const pause = (can: Can<VenueKey>, venueId: string) => () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        pauseAfterReturnIn(tx, can as Can<'publish.back'>, venueId),
      )
    /** A venue on a till: one without has no automatic publishing to pause. */
    const onATill = async () => {
      const { venueId, till } = await venue()
      await world.owner.query(
        'update restro.barsy_venues set venue_id = $1 where integration_id = $2 and bid = $3',
        [venueId, till.integrationId, till.bid],
      )
      return venueId
    }

    it('refuses a proof of another permission, venue or organisation', async () => {
      const [venueId, another] = [await onATill(), await onATill()]
      await refuses(pause(seedCan('publish.auto', world.tenantId, venueId), venueId))
      await refuses(pause(seedCan('publish.back', world.tenantId, another), venueId))
      await refuses(pause(seedCan('publish.back', otherTenantId, venueId), venueId))
    })

    it('pauses with the proof of the return', async () => {
      const venueId = await onATill()
      await writes(pause(seedCan('publish.back', world.tenantId, venueId), venueId))
    })
  })

  describe.each(Object.entries(IN_AN_ORGANIZATION))(
    '%s',
    (_name, [key, write, more]: readonly [PermissionKey, Write, More?]) => {
      const rowOf = () => venue(more)

      it('refuses somebody without it, whatever else they may do', async () => {
        const row = await rowOf()
        const nobody = await world.addUser('member')
        await refuses(() =>
          write(everywhere({ kind: 'user', userId: nobody, sessionId: 'ses-nobody' }), row),
        )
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
        if (!more?.noVenue) await leavesAnotherOrganizationAlone(write, everywhere(holder))
        const there = organizationAuthority({
          ...{ tenantId: otherTenantId, actor: holder, signedInAt: new Date() },
        })
        await refuses(() => write(there, rowThere()))
      })

      it('refuses each of Restro’s own jobs', async () => {
        const { job } = more ?? {}
        const row = await rowOf()
        await refusesEveryJob(write, row, job && [job])
        if (!job) return
        const { tenantId } = world
        await writes(() => write(systemAuthority({ tenantId, reason: job }) as never, row))
      })

      it('refuses the proof of a sign-up', async () => {
        const row = await rowOf()
        await refuses(() => write(signUpAuthority(world.tenantId) as never, row))
      })

      it('asks for the password again where the permission does', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        const signIn = more?.signIn ?? PERMISSION_LIST[key].signIn
        const attempt = () => write(everywhere(holder, LONG_AGO), row)
        await (signIn === 'fresh' ? refuses : writes)(attempt)
      })

      it('writes for somebody who has it', async () => {
        const row = await rowOf()
        const holder = await personWith(world, { [EVERYWHERE]: held(key) })
        await writes(() => write(everywhere(holder), row))
      })
    },
  )

  describe('provisionTenant', () => {
    const make = (by: unknown) =>
      provisionTenant(world.app, by as Authority<'sign_up'>, 'Night group')
    const namesOf = async (ids: readonly string[]) =>
      (
        await world.owner.query<{ name: string }>(
          'select name from restro.tenants where id = any($1)',
          [ids],
        )
      ).rows.map(({ name }) => name)

    it('refuses a person, whatever they may do, where the organisation is not there yet', async () => {
      const tenantId = newId('tn')
      const all = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')
      const actor = await personWith(world, { [EVERYWHERE]: all })
      const theirs = organizationAuthority({ tenantId, actor, signedInAt: new Date() })
      await expect(make(theirs)).rejects.toMatchObject(refused)
      await refuses(() => make(everywhere(actor)))
      expect(await namesOf([tenantId])).toEqual([])
    })

    it('refuses each of Restro’s own jobs', async () => {
      const tenantId = newId('tn')
      for (const reason of JOBS) {
        const job = systemAuthority({ tenantId, reason }) as Authority<'edit'>
        await expect(make(job)).rejects.toMatchObject(refused)
      }
      expect(await namesOf([tenantId])).toEqual([])
    })

    it('makes the one organisation the sign-up is for', async () => {
      const tenantId = newId('tn')
      expect(await make(signUpAuthority(tenantId))).toMatchObject({ created: true })
      expect(await namesOf([tenantId])).toEqual(['Night group'])
      await world.owner.query('delete from restro.tenants where id = $1', [tenantId])
    })

    it('writes nothing to an organisation that is there', async () => {
      const before = await stored()
      expect(await make(signUpAuthority(otherTenantId))).toMatchObject({ created: false })
      expect(await stored()).toEqual(before)
    })
  })

  describe.each(Object.entries(RESTRO))('%s', (_name, [, write]) => {
    const team = async (): Promise<ServiceActor> => {
      const userId = await world.addUser()
      await world.addOperator(userId)
      return { kind: 'operator', userId, sessionId: `ses-${userId}` }
    }
    /** Its module is off, so that the access to it can be removed. */
    const rowOf = async () => {
      const row = await venue()
      await setModules(world.app, seedAuthority(world.tenantId), {
        ...{ venueId: row.venueId, modules: { ordering: false } },
      })
      return row
    }

    it('refuses the organisation’s own people, an owner too', async () => {
      const row = await rowOf()
      const userId = await world.addUser('owner')
      await refuses(() =>
        write(at({ kind: 'user', userId, sessionId: `ses-${userId}` }, row.venueId), row),
      )
      const all = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')
      const others = await personWith(world, { [EVERYWHERE]: all })
      await refuses(() => write(at(others, row.venueId), row))
    })

    it('refuses somebody who only says they are of Restro’s team', async () => {
      const row = await rowOf()
      const userId = await world.addUser('owner')
      await refuses(() =>
        write(at({ kind: 'operator', userId, sessionId: `ses-${userId}` }, row.venueId), row),
      )
    })

    it('refuses the authority of one venue on another, and an old sign-in', async () => {
      const [row, other] = [await rowOf(), await rowOf()]
      const member = await team()
      await refuses(() => write(at(member, other.venueId), row))
      await refuses(() => write(at(member, row.venueId, LONG_AGO), row))
      await leavesAnotherOrganizationAlone(write, at(member, otherVenueId))
    })

    it('refuses each of Restro’s own jobs', async () => {
      await refusesEveryJob(write, await rowOf())
    })

    it('writes for somebody of Restro’s team', async () => {
      const row = await rowOf()
      const member = await team()
      await writes(() => write(at(member, row.venueId), row))
    })
  })
})
