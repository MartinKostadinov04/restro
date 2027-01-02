// What somebody may do, read from their roles and answered in the new permissions (the
// permissions plan, §3 and §7), on a real Postgres as the restro_app role: it agrees with
// `resolveGrants`, which answers the unmoved checks, for every kind of person and way in, and it
// says why not.
// Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type ShippedRole,
  shippedRole,
  type Where,
} from '../../access'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { newId } from '../../ids'
import { newPermissionsOfRole } from '../../testing/old-permissions/convert'
import { prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import type { ServiceActor } from '../context'
import { DEFAULT_ROLE_PERMISSIONS, type Permission } from '../permissions'
import { readVenueAccess } from '../staff-read'
import { readStanding, type Standing } from './standing'

const shippedFor = (key: PermissionKey): readonly ShippedRole[] => PERMISSION_LIST[key].roles
const VENUE_KEYS = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place === 'venue')

describe.skipIf(!hasDatabase)('what somebody may do (as the restro_app role)', () => {
  let world: ServiceWorld
  let other: ServiceWorld
  let tabletSession: string

  beforeAll(async () => {
    world = await openServiceWorld('standing')
    other = await openServiceWorld('standing-other')
    tabletSession = randomUUID()
    await world.addSharedDevice(tabletSession)
    // Every module on, so that only the person decides below.
    await setModules(world, { ordering: true, reservations: true, song_requests: true })
  })
  afterAll(async () => {
    await other?.close()
    await world?.close()
  })

  const setModules = (at: ServiceWorld, modules: Record<string, boolean>) =>
    at.owner.query(
      `update restro.venues set settings = settings || jsonb_build_object('modules', $2::jsonb) where id = $1`,
      [at.venueId, JSON.stringify(modules)],
    )
  const user = (userId: string, sessionId: string = randomUUID()): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId,
  })
  const standing = (actor: ServiceActor, signedInAt: Date | undefined = new Date()) =>
    readStanding(world.app, { tenantId: world.tenantId, actor, signedInAt })
  const here = <K extends PermissionKey>(key: K) =>
    ({ venueId: PERMISSION_LIST[key].place === 'org' ? null : world.venueId }) as Where<K>
  const held = ({ access }: Standing, keys: readonly PermissionKey[] = PERMISSION_KEYS) =>
    keys.filter((key) => access.holds(key, here(key)))
  const roleKeys = (today: readonly Permission[]) => newPermissionsOfRole(today)

  it('gives an owner everything an organisation can hold, and an admin all but the owner’s own', async () => {
    const owner = await standing(user(await world.addUser('owner')))
    expect(held(owner)).toEqual(PERMISSION_KEYS.filter((key) => shippedFor(key).includes('owner')))
    const admin = await standing(user(await world.addUser('admin')))
    expect(held(admin)).toEqual(PERMISSION_KEYS.filter((key) => shippedFor(key).includes('admin')))
  })

  it.each([
    ['staff', DEFAULT_ROLE_PERMISSIONS.staff],
    ['manager', DEFAULT_ROLE_PERMISSIONS.manager],
    ['a DJ', ['songs.queue', 'ordering.pause']],
    ['one with a single right', ['reservations.manage']],
  ] as const)('gives %s what their role holds today, and at no other venue', async (_, today) => {
    const userId = await world.addUser('member')
    await world.addStaff(today, userId)
    const actor = user(userId)
    const now = await readVenueAccess(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })
    expect(now.ok && now.permissions.toSorted()).toEqual(today.toSorted())
    const person = await standing(actor)
    expect(held(person)).toEqual(roleKeys(today))
    expect(person.access.holds('tonight.see', { venueId: other.venueId })).toBe(false)
    expect(person.whyNot('tonight.see', { venueId: other.venueId })).toContain('venue_missing')
  })

  it('gives nothing to a member with no role, a person who left, a stranger and a guest', async () => {
    const left = await world.addUser('member')
    const staffMemberId = await world.addStaff(DEFAULT_ROLE_PERMISSIONS.manager, left)
    await world.owner.query('update restro.staff_members set archived_at = now() where id = $1', [
      staffMemberId,
    ])
    const nobody = [
      user(await world.addUser('member')),
      user(left),
      user(await world.addUser()),
      user(await other.addUser('owner')),
      { kind: 'guest', deviceId: 'dv_x' } as unknown as ServiceActor,
    ]
    for (const actor of nobody) expect(held(await standing(actor))).toEqual([])
  })

  it('cuts by how old the sign-in is, and says to sign in again', async () => {
    const actor = user(await world.addUser('owner'))
    const old = await standing(actor, new Date(Date.now() - 16 * 60_000))
    expect(held(old)).toEqual(
      PERMISSION_KEYS.filter(
        (key) => shippedFor(key).includes('owner') && PERMISSION_LIST[key].signIn !== 'fresh',
      ),
    )
    expect(old.whyNot('owner.rename', { venueId: null })).toEqual(['sign_in_again'])
    expect((await standing(actor)).whyNot('owner.rename', { venueId: null })).toEqual([])
    expect(held(await readStanding(world.app, { tenantId: world.tenantId, actor }))).toEqual(
      held(old),
    )
  })

  it('gives a shared tablet its own list, whoever’s account it is, and a PIN the person’s', async () => {
    const owner = await world.addUser('owner')
    const tablet = await standing(user(owner, tabletSession))
    const staffs = roleKeys(DEFAULT_ROLE_PERMISSIONS.staff)
    expect(held(tablet)).toEqual(
      PERMISSION_KEYS.filter(
        (key) =>
          PERMISSION_LIST[key].signIn === 'tap' &&
          // What waits about money: the tablet shows it, whoever stands at it (#1275).
          (staffs.includes(key) || key === 'payments.todo_see'),
      ),
    )
    expect(tablet.whyNot('records.log', { venueId: world.venueId })).toEqual(['pin_required'])
    // A tap opens it for a person, but the tablet's own list doesn't have it (ticket #1269).
    expect(tablet.whyNot('songs.play', { venueId: world.venueId })).toEqual(['not_allowed'])
    expect(tablet.whyNot('publish.now', { venueId: world.venueId })).toEqual([
      'own_sign_in_required',
    ])
    // An old sign-in stands in the way too: today some screens ask for the password first.
    const old = await standing(user(owner, tabletSession), new Date(Date.now() - 16 * 60_000))
    expect(old.whyNot('songs.settings', { venueId: world.venueId })).toEqual([
      'own_sign_in_required',
      'sign_in_again',
    ])
    expect(old.whyNot('publish.now', { venueId: world.venueId })).toEqual(['own_sign_in_required'])
    const manager = await world.addStaff(DEFAULT_ROLE_PERMISSIONS.manager)
    const pin = (staffMemberId: string, sessionId: string): ServiceActor => ({
      kind: 'staff',
      staffMemberId: staffMemberId as `sm_${string}`,
      sessionId,
    })
    const named = await standing(pin(manager, tabletSession))
    expect(held(named)).toEqual(
      roleKeys(DEFAULT_ROLE_PERMISSIONS.manager).filter((key) =>
        ['tap', 'pin'].includes(PERMISSION_LIST[key].signIn),
      ),
    )
    // Not on a tablet: a PIN is good for nothing.
    expect(held(await standing(pin(manager, randomUUID())))).toEqual([])
    const [first] = held(named)
    expect(first && named.access.check(first, here(first))?.who).toEqual({
      kind: 'person',
      staffMemberId: manager,
      userId: null,
    })
  })

  it('gives Restro’s team everything while its grant is live, but not on a tablet', async () => {
    const team = await world.addUser()
    await world.addOperator(team)
    const operator = (sessionId: string = randomUUID()): ServiceActor => ({
      kind: 'operator',
      userId: team,
      sessionId,
    })
    expect(held(await standing(operator()))).toEqual([...PERMISSION_KEYS])
    expect(held(await standing(operator(tabletSession)))).toEqual([])
    const ended = await world.addUser()
    await world.addOperator(ended, true)
    expect(held(await standing({ ...operator(), userId: ended } as ServiceActor))).toEqual([])
  })

  it('compares what somebody’s roles contain, place by place, however they signed in', async () => {
    const venueId = world.venueId
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Bar',
      slug: testSlug('bar'),
    })
    const keys = roleKeys(['night.view_full', 'log.view'])
    const member = await world.addUser('member')
    await world.addStaff(['night.view_full', 'log.view'], member)
    for (const signedInAt of [new Date(), new Date(0)]) {
      const staff = await standing(user(member), signedInAt)
      expect(staff.holdsAllOf([])).toBe(true)
      expect(staff.holdsAllOf([{ venueId, keys }])).toBe(true)
      expect(staff.holdsAllOf([{ venueId, keys: [...keys, 'people.edit'] }])).toBe(false)
      expect(staff.holdsAllOf([{ venueId: second.id, keys }])).toBe(false)
      expect(
        staff.holdsAllOf([
          { venueId, keys },
          { venueId: null, keys },
        ]),
      ).toBe(false)

      const admin = await standing(user(await world.addUser('admin')), signedInAt)
      const all = shippedRole('admin').permissions
      expect(admin.holdsAllOf([{ venueId: null, keys: all }])).toBe(true)
      expect(admin.holdsAllOf([{ venueId: second.id, keys }])).toBe(true)
      expect(admin.holdsAllOf([{ venueId: null, keys: [...all, 'owner.owners'] }])).toBe(false)
    }
    const stranger = await standing(user(await world.addUser()))
    expect(stranger.holdsAllOf([{ venueId, keys }])).toBe(false)
    // The tablet's own account has no role to compare.
    const tablet = await standing(user(await world.addUser('owner'), tabletSession))
    expect(tablet.holdsAllOf([{ venueId, keys }])).toBe(false)
  })

  it('counts at a deleted venue only what is held for the whole organisation', async () => {
    const gone = await prepareVenue(world.app, world.tenantId, {
      name: 'Gone',
      slug: testSlug('gone'),
    })
    const keys = roleKeys(['log.view'])
    const member = await world.addUser('member')
    await world.addStaff(['log.view'], member)
    const there = [{ venueId: gone.id, keys }]
    await world.owner.query('update restro.venues set archived_at = now() where id = $1', [gone.id])
    expect((await standing(user(member))).holdsAllOf(there)).toBe(false)
    expect((await standing(user(await world.addUser('admin')))).holdsAllOf(there)).toBe(true)
  })

  it('says no right of theirs opens it too, where the venue is missing or its module is off', async () => {
    const nowhere = { venueId: newId('vn') }
    const owner = user(await world.addUser('owner'))
    const member = await world.addUser('member')
    await world.addStaff(['night.view_full', 'log.view'], member)
    expect((await standing(owner)).whyNot('venue.features', nowhere)).toEqual(['venue_missing'])
    const staff = await standing(user(member))
    expect(staff.whyNot('venue.features', nowhere)).toEqual(['venue_missing', 'not_allowed'])
    // Held at one venue is not held at one that is not there.
    expect(staff.whyNot('records.log', nowhere)).toEqual(['venue_missing', 'not_allowed'])
    await setModules(world, { ordering: true, reservations: true, song_requests: false })
    const off = await standing(user(member))
    await setModules(world, { ordering: true, reservations: true, song_requests: true })
    expect(off.whyNot('songs.play', { venueId: world.venueId })).toEqual([
      'module_off',
      'not_allowed',
    ])
  })

  it('does not know somebody who left, nor a tablet at a venue it is not of', async () => {
    const here = { venueId: world.venueId }
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Second',
      slug: testSlug('standing'),
    })
    await world.owner.query(
      `update restro.venues set settings =
         (select settings from restro.venues where id = $1) where id = $2`,
      [world.venueId, second.id],
    )
    const left = await world.addUser('member')
    await world.owner.query('update restro.staff_members set archived_at = now() where id = $1', [
      await world.addStaff(DEFAULT_ROLE_PERMISSIONS.manager, left),
    ])
    for (const userId of [left, await world.addUser()]) {
      const gone = await standing(user(userId))
      expect(gone.whyNot('songs.play', here)).toEqual(['actor_unknown', 'not_allowed'])
    }
    // A member who never had a role is known: they only hold nothing.
    const plain = await standing(user(await world.addUser('member')))
    expect(plain.whyNot('songs.play', here)).toEqual(['not_allowed'])

    const tablet = await standing(user(await world.addUser('owner'), tabletSession))
    const elsewhere = { venueId: second.id }
    expect(tablet.whyNot('songs.play', elsewhere)).toEqual(['actor_unknown'])
    expect(tablet.whyNot('songs.settings', elsewhere)).toEqual([
      'actor_unknown',
      'own_sign_in_required',
    ])
    expect(tablet.whyNot('songs.settings', here)).toEqual(['own_sign_in_required'])
    await world.owner.query('update restro.venues set archived_at = now() where id = $1', [
      second.id,
    ])
  })

  it('says a nameless tablet does not hold a key of a module that is off, where it never did', async () => {
    const session = randomUUID()
    await world.addSharedDevice(session)
    const tablet = user(await world.addUser('owner'), session)
    await setModules(world, { ordering: true, reservations: true, song_requests: false })
    const off = await standing(tablet)
    await setModules(world, { ordering: true, reservations: true, song_requests: true })
    const on = await standing(tablet)
    const here = { venueId: world.venueId }
    expect(on.whyNot('songs.play', here)).toEqual(['not_allowed'])
    expect(off.whyNot('songs.play', here)).toEqual(['module_off', 'not_allowed'])
  })

  it('refuses what belongs to a module that is off, and a deleted venue', async () => {
    const actor = user(await world.addUser('owner'))
    await setModules(world, { ordering: true, reservations: true, song_requests: false })
    const off = await standing(actor)
    expect(off.whyNot('songs.play', { venueId: world.venueId })).toEqual(['module_off'])
    expect(held(off, VENUE_KEYS)).toEqual(
      VENUE_KEYS.filter((key) => PERMISSION_LIST[key].module !== 'song_requests'),
    )
    await setModules(world, { ordering: true, reservations: true, song_requests: true })
    await world.owner.query('update restro.venues set archived_at = now() where id = $1', [
      world.venueId,
    ])
    const gone = await standing(actor)
    await world.owner.query('update restro.venues set archived_at = null where id = $1', [
      world.venueId,
    ])
    expect(held(gone, VENUE_KEYS)).toEqual([])
    expect(gone.whyNot('menu.see', { venueId: world.venueId })).toEqual(['venue_missing'])
  })
})
