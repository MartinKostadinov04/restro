// Who may switch a module, and who may give a venue access to one (D155, D210, #1026): the two
// actions of the Modules card, called as each person of an organisation and as Restro's team, on a
// real Postgres as restro_app. A sign-in of the team carries the role `owner` in the organisation
// it entered (D211), so the role is `owner` in every row of the team here too: what tells the two
// apart is the `operators` row alone. The writers' own refusals are packages/core's tests.
import { randomUUID } from 'node:crypto'

import {
  JOB_NAMES,
  NEW_VENUE_MODULES,
  newId,
  readModules,
  readOpenedModules,
  type VenueModules,
} from '@restro/core'
import { setOpenedModules } from '@restro/core/apply'
import { prepareVenue } from '@restro/core/prepare-venue'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked, jobsModule, seen } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { openModuleAction, switchModuleAction } from './modules-actions'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

const MODULES = ['ordering', 'reservations', 'song_requests'] as const
const NOTHING: VenueModules = NEW_VENUE_MODULES
const FORBIDDEN = { ok: false, error: 'forbidden' }

describe.skipIf(!hasDatabase)('the actions of the Modules card', () => {
  let owner: pg.Pool
  let app: DbPool
  let org: SeededOrg
  let other: SeededOrg
  const team = `team-${randomUUID()}`
  const people = {
    owner: () => org.ownerId,
    admin: () => org.adminId,
    member: () => org.memberId,
    team: () => team,
  }
  type Person = keyof typeof people

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, 'MODA')
    other = await seedOrg(app, owner, 'MODB')
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      team,
      'Restro team',
      `${team}@example.test`,
    ])
    await owner.query('insert into restro.operators (user_id, granted_by) values ($1, $2)', [
      team,
      'test',
    ])
  }, 120_000)

  afterAll(async () => {
    await owner?.query('delete from restro.operators where user_id = $1', [team])
    await removeOrgs(owner, [org, other])
    await owner?.query('delete from restro.auth_user where id = $1', [team])
    await owner?.end()
  }, 120_000)

  beforeEach(() => {
    seen.reset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Asks as the person, on their own sign-in unless the test names another. */
  const as = (person: Person, more: { sessionId?: string; signedInAt?: Date } = {}) => {
    asked.person = {
      userId: people[person](),
      tenantId: org.tenantId,
      role: person === 'team' ? 'owner' : person,
      sessionId: `personal-${randomUUID()}`,
      restroTeam: person === 'team',
      ...more,
    }
  }

  /** A venue of the organisation made as the admin's form makes it, with access to `opened`. */
  const venueWith = async (opened: Partial<VenueModules> = {}, tenantId = org.tenantId) => {
    const venue = await prepareVenue(app, tenantId, {
      name: 'Modules',
      slug: `mod-${randomUUID().slice(0, 13)}`,
      modules: NOTHING,
    })
    if (Object.keys(opened).length > 0) {
      await setOpenedModules(app, tenantId, { venueId: venue.id, opened })
    }
    return venue.id
  }

  const stateOf = async (venueId: string) => {
    const { rows } = await owner.query<{ settings: unknown }>(
      'select settings from restro.venues where id = $1',
      [venueId],
    )
    return { on: readModules(rows[0]?.settings), opened: readOpenedModules(rows[0]?.settings) }
  }

  describe('who may do what', () => {
    it.each([
      { person: 'owner', switches: true, gives: false },
      { person: 'team', switches: true, gives: true },
      { person: 'admin', switches: false, gives: false },
      { person: 'member', switches: false, gives: false },
    ] as const)('$person: on and off $switches, access $gives', async (row) => {
      const id = await venueWith({ reservations: true })
      for (const on of [true, false]) {
        const before = await stateOf(id)
        as(row.person)
        const answer = await switchModuleAction({ venueId: id, module: 'reservations', on })
        expect(answer).toEqual(
          row.switches ? { ok: true, modules: { ...NOTHING, reservations: on } } : FORBIDDEN,
        )
        if (!row.switches) expect(await stateOf(id)).toEqual(before)
      }
      for (const opened of [true, false]) {
        const before = await stateOf(id)
        as(row.person)
        const answer = await openModuleAction({ venueId: id, module: 'song_requests', opened })
        expect(answer).toEqual(
          row.gives
            ? { ok: true, opened: { ...NOTHING, reservations: true, song_requests: opened } }
            : FORBIDDEN,
        )
        if (!row.gives) expect(await stateOf(id)).toEqual(before)
      }
      expect((await stateOf(id)).on).toEqual(NOTHING)
    })

    it('refuses everything on a shared device, for the owner and for the team', async () => {
      const id = await venueWith({ reservations: true })
      const before = await stateOf(id)
      for (const person of ['owner', 'team'] as const) {
        as(person, { sessionId: org.venues[0].deviceSession })
        expect(await switchModuleAction({ venueId: id, module: 'reservations', on: true })).toEqual(
          FORBIDDEN,
        )
        expect(
          await openModuleAction({ venueId: id, module: 'song_requests', opened: true }),
        ).toEqual(FORBIDDEN)
      }
      expect(await stateOf(id)).toEqual(before)
      expect(seen.revalidated).toEqual([])
    })

    it('asks the team’s record, not what the session or its role claims', async () => {
      const id = await venueWith()
      as('owner')
      if (asked.person !== null) asked.person = { ...asked.person, restroTeam: true }
      expect(
        await openModuleAction({ venueId: id, module: 'song_requests', opened: true }),
      ).toEqual(FORBIDDEN)
      expect((await stateOf(id)).opened).toEqual(NOTHING)
    })

    it('asks for the password again after 15 minutes, before anything is written', async () => {
      const id = await venueWith({ reservations: true })
      const before = await stateOf(id)
      const signedInAt = new Date(Date.now() - 16 * 60_000)
      const again = { ok: false, error: 'sign_in_again' }
      for (const person of ['owner', 'team'] as const) {
        as(person, { signedInAt })
        expect(await switchModuleAction({ venueId: id, module: 'reservations', on: true })).toEqual(
          again,
        )
      }
      expect(
        await openModuleAction({ venueId: id, module: 'song_requests', opened: true }),
      ).toEqual(again)
      expect(await stateOf(id)).toEqual(before)

      // The team is asked before it hears that a venue is missing; nobody else is asked at all.
      const elsewhere = { venueId: newId('vn'), module: 'song_requests', opened: true }
      expect(await openModuleAction(elsewhere)).toEqual(again)
      as('owner', { signedInAt })
      expect(await openModuleAction(elsewhere)).toEqual(FORBIDDEN)
      as('team', { signedInAt, sessionId: org.venues[0].deviceSession })
      expect(await openModuleAction(elsewhere)).toEqual(FORBIDDEN)
    })
  })

  describe('what a request may ask', () => {
    it('refuses a crafted module, venue or extra field before asking who it is', async () => {
      const id = await venueWith()
      as('team')
      for (const module of [
        'menu',
        'modules',
        '__proto__',
        'constructor',
        '',
        null,
        ['ordering'],
      ]) {
        expect(await switchModuleAction({ venueId: id, module, on: true })).toEqual({
          ok: false,
          error: 'invalid',
        })
        expect(await openModuleAction({ venueId: id, module, opened: true })).toEqual({
          ok: false,
          error: 'invalid',
        })
      }
      for (const input of [
        null,
        { venueId: 'vn_nope', module: 'ordering', opened: true },
        { venueId: id, module: 'ordering', opened: 'yes' },
        { venueId: id, module: 'ordering' },
        { venueId: id, module: 'ordering', opened: true, on: true },
        { venueId: id, module: 'ordering', opened: true, tenantId: other.tenantId },
      ]) {
        expect(await openModuleAction(input)).toEqual({ ok: false, error: 'invalid' })
      }
      expect(await stateOf(id)).toEqual({ on: NOTHING, opened: NOTHING })
    })

    it('refuses another organisation’s venue, for the team too', async () => {
      const id = await venueWith({ reservations: true }, other.tenantId)
      const before = await stateOf(id)
      const missing = { ok: false, error: 'venue_missing' }
      as('team')
      expect(await switchModuleAction({ venueId: id, module: 'reservations', on: true })).toEqual(
        missing,
      )
      expect(
        await openModuleAction({ venueId: id, module: 'song_requests', opened: true }),
      ).toEqual(missing)
      expect(
        await openModuleAction({ venueId: newId('vn'), module: 'ordering', opened: true }),
      ).toEqual(missing)
      expect(await stateOf(id)).toEqual(before)
    })

    it('switches on only a module the venue has access to, for the owner and the team', async () => {
      const id = await venueWith()
      for (const person of ['owner', 'team'] as const) {
        for (const module of ['reservations', 'song_requests'] as const) {
          as(person)
          expect(await switchModuleAction({ venueId: id, module, on: true })).toEqual({
            ok: false,
            error: 'module_not_opened',
          })
        }
        // A venue made by hand has no till: that is the reason it hears, access or not.
        expect(await switchModuleAction({ venueId: id, module: 'ordering', on: true })).toEqual({
          ok: false,
          error: 'no_bill',
        })
      }
      expect((await stateOf(id)).on).toEqual(NOTHING)
      expect(seen.jobs).toEqual([])
    })

    it('keeps the access to a module that is on', async () => {
      const id = await venueWith({ song_requests: true })
      as('team')
      expect(await switchModuleAction({ venueId: id, module: 'song_requests', on: true })).toEqual({
        ok: true,
        modules: { ...NOTHING, song_requests: true },
      })
      const close = { venueId: id, module: 'song_requests', opened: false }
      expect(await openModuleAction(close)).toEqual({ ok: false, error: 'module_on' })
      expect(await switchModuleAction({ venueId: id, module: 'song_requests', on: false })).toEqual(
        {
          ok: true,
          modules: NOTHING,
        },
      )
      expect(await openModuleAction(close)).toEqual({ ok: true, opened: NOTHING })
    })
  })

  it('gives and removes access to each module, and writes the file guests read for none', async () => {
    const id = await venueWith()
    for (const module of MODULES) {
      for (const opened of [true, false]) {
        as('team')
        seen.reset()
        expect(await openModuleAction({ venueId: id, module, opened })).toEqual({
          ok: true,
          opened: { ...NOTHING, [module]: opened },
        })
        expect(seen.jobs).toEqual([])
        expect(seen.revalidated.length).toBeGreaterThan(0)
      }
    }
  })

  describe('the files guests read', () => {
    const queueFile = (venueId: string) => ({
      name: JOB_NAMES.publishSongQueue,
      data: { tenantId: org.tenantId, venueId },
    })
    const index = () => ({
      name: JOB_NAMES.publishOrganizationIndex,
      data: { tenantId: org.tenantId },
    })

    it.each([
      { to: 'on', on: true },
      { to: 'off', on: false },
    ])(
      'writes the song queue and the organisation’s file again when song requests go $to',
      async ({ on }) => {
        const id = await venueWith({ song_requests: true })
        as('owner')
        if (!on) await switchModuleAction({ venueId: id, module: 'song_requests', on: true })
        seen.reset()
        expect(
          await switchModuleAction({ venueId: id, module: 'song_requests', on }),
        ).toMatchObject({
          ok: true,
        })
        expect(seen.jobs).toEqual([queueFile(id), index()])
      },
    )

    it('writes both again when song requests are saved as they already are', async () => {
      const id = await venueWith({ song_requests: true })
      as('owner')
      await switchModuleAction({ venueId: id, module: 'song_requests', on: true })
      seen.reset()
      expect(
        await switchModuleAction({ venueId: id, module: 'song_requests', on: true }),
      ).toMatchObject({ ok: true })
      expect(seen.jobs).toEqual([queueFile(id), index()])
    })

    it('writes neither when another module is switched', async () => {
      const id = await venueWith({ reservations: true })
      for (const on of [true, false]) {
        as('owner')
        expect(await switchModuleAction({ venueId: id, module: 'reservations', on })).toMatchObject(
          { ok: true },
        )
      }
      expect(seen.jobs).toEqual([])
    })

    it('never switches song requests off without the song queue’s job', async () => {
      const id = await venueWith({ song_requests: true })
      as('owner')
      await switchModuleAction({ venueId: id, module: 'song_requests', on: true })
      seen.reset()
      vi.spyOn(jobsModule, 'enqueueJobIn').mockRejectedValueOnce(new Error('queue down'))
      expect(await switchModuleAction({ venueId: id, module: 'song_requests', on: false })).toEqual(
        { ok: false, error: 'failed' },
      )
      expect((await stateOf(id)).on).toEqual({ ...NOTHING, song_requests: true })
      expect(seen.jobs).toEqual([])
      expect(seen.errors).toEqual([expect.stringContaining('modules_action_failed')])
    })

    it('still writes the song queue again when the organisation’s file cannot be queued', async () => {
      const id = await venueWith({ song_requests: true })
      as('owner')
      vi.spyOn(jobsModule, 'enqueueJob').mockRejectedValueOnce(new Error('queue down'))
      expect(
        await switchModuleAction({ venueId: id, module: 'song_requests', on: true }),
      ).toMatchObject({ ok: true })
      expect(seen.jobs).toEqual([queueFile(id)])
      expect(seen.errors).toEqual([expect.stringContaining('modules_index_not_queued')])
    })
  })

  it('records what the team does as the team’s, and leaves no line for the owner', async () => {
    const id = await venueWith({ song_requests: true })
    const lines = async () =>
      (
        await owner.query<{ actor: string; line: string }>(
          `select actor, concat_ws(':', kind, reason) as line from restro.log_entries
            where venue_id = $1 and kind like 'restro.%' order by seq`,
          [id],
        )
      ).rows
    as('owner')
    await switchModuleAction({ venueId: id, module: 'song_requests', on: true })
    expect(await lines()).toEqual([])
    as('team')
    await switchModuleAction({ venueId: id, module: 'song_requests', on: false })
    await openModuleAction({ venueId: id, module: 'song_requests', opened: false })
    // Already so: nothing moved, so nothing is written down.
    await openModuleAction({ venueId: id, module: 'song_requests', opened: false })
    const line = { actor: `operator:${team}`, line: 'restro.changed:modules' }
    expect(await lines()).toEqual([line, line])
  })
})
