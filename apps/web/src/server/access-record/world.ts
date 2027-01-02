// The people the record of access asks about, on a real Postgres: one organisation with two venues
// (the attack tests' world), another with every module off and a third with Ordering off and
// Reservations on, everybody who can stand in front of them, and each one's way in. Every person has
// a real sign-in: a session row and the signed cookie Better Auth reads, so the real `getAccess`
// finds them. Written with the owner's connection, as the attack tests' seed is.
//
// A new kind of person (another door for Restro's team, a new way in) is one more `add` in
// `seedRecordWorld`; the record then names them on every line.
import { createHmac, randomBytes, randomUUID } from 'node:crypto'

import { newId } from '@restro/core'
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  type Permission,
  roleRows,
} from '@restro/core/role-rows-testing'
import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  type DefaultRoleKind,
  deviceKeyHash,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'
import { makeSignature } from 'better-auth/crypto'
import type pg from 'pg'

import { DEVICE_KEY_COOKIE } from '../cookie-prefix'
import {
  openTheVenues,
  removeOrgs,
  type SeededOrg,
  seedOrg,
  type VenueClock,
} from '../security/tests/attack-world'
import { PIN_PEPPER } from './fakes'

/** The lines of an answer in the record, in order: how somebody got in. */
export const WAYS = [
  'own sign-in',
  'one old permission',
  'signed in earlier',
  'tablet, nobody named',
  'tablet with a PIN',
  'paired tablet with a PIN',
  'every module off',
  'ordering off',
] as const
export type Way = (typeof WAYS)[number]

export interface Person {
  /** How the record names them. */
  readonly name: string
  readonly way: Way
  /** The cookies their browser sends; empty for nobody signed in. */
  readonly cookie: string
  /** The world whose ids they ask about. */
  readonly world: SeededOrg
  /** The PIN they type where one is asked for; nobody's for whoever has none. */
  readonly pin: string
  /** Their account; empty for nobody signed in. */
  readonly userId: string
  /** The organisation their pages were drawn in, which a form sends back (`drawn-organization.ts`). */
  readonly drawnIn: string
}

export interface RecordWorld {
  readonly org: SeededOrg
  /** Another organisation, whose venues have every module off. */
  readonly quiet: SeededOrg
  /** A third, whose venues have Reservations on and Ordering off. */
  readonly half: SeededOrg
  readonly people: readonly Person[]
  readonly accounts: readonly string[]
}

/** What the record's roles hold at the venue. No `holds`: the default role of that kind, unedited. */
const ROLES: readonly {
  readonly name: string
  readonly kind?: DefaultRoleKind
  readonly holds?: readonly Permission[]
  /** Named on a paired tablet too, beside the marked one everybody here is named on. */
  readonly onPaired?: true
}[] = [
  { name: 'venue owner', kind: 'owner' },
  { name: 'manager', kind: 'manager' },
  { name: 'staff', kind: 'staff' },
  { name: 'staff and log', holds: [...DEFAULT_ROLE_PERMISSIONS.staff, 'log.view'] },
  { name: 'DJ', holds: ['songs.queue', 'ordering.pause'] },
  {
    name: 'reservations only',
    holds: [
      'reservations.tonight',
      'reservations.manage',
      'reservations.pay_rule',
      'reservations.block',
      'reservations.edit_past',
      'reservations.end_night',
      'settings.reservations',
      'settings.guests',
    ],
  },
  // A tablet's screens offer what its own fixed list allows, and the PIN's person decides: this one
  // may restore a deleted booking there, and never opens Reservations on their own sign-in.
  { name: 'reservations.manage only', holds: ['reservations.manage'], onPaired: true },
  { name: 'empty role', holds: [] },
]

const SEED = ['restro', 'system', 'access-record'] as const
/** A PIN nobody in the record has. */
const NO_PIN = '0000'
/** Longer ago than the 15 minutes a password counts as just typed (D122 §7). */
const EARLIER = '20 minutes'

/** A PIN as the database keeps it (`packages/core/src/service/pins.ts`). */
const pinHmacOf = (tenantId: string, pin: string) =>
  createHmac('sha256', PIN_PEPPER).update(`${tenantId}|${pin}`).digest('hex')

/**
 * The record's venues keep the calendar's day in UTC, so their night ends at midnight UTC, the one
 * moment the runner keeps clear of.
 */
const CALENDAR_DAY: VenueClock = { timezone: 'UTC', serviceDayEndsAt: '00:00' }

/**
 * Open all that day: the record asks who may open a table, not when (outside the hours Tonight
 * asks first, #1338).
 */
const ALL_DAY = { opens: '00:00', lastOrders: '23:45', closes: '23:59' } as const
const OPEN_ALL_DAY = {
  serviceDayEndsAt: '00:00',
  serviceHours: {
    mon: ALL_DAY,
    tue: ALL_DAY,
    wed: ALL_DAY,
    thu: ALL_DAY,
    fri: ALL_DAY,
    sat: ALL_DAY,
    sun: ALL_DAY,
  },
}

/** Writes the world and everybody in it. */
export async function seedRecordWorld(app: DbPool, owner: pg.Pool): Promise<RecordWorld> {
  const org = await seedOrg(app, owner, 'RECORD', CALENDAR_DAY)
  const quiet = await seedOrg(app, owner, 'QUIET', CALENDAR_DAY)
  const half = await seedOrg(app, owner, 'HALF', CALENDAR_DAY)
  for (const world of [org, quiet, half]) await openTheVenues(owner, world, OPEN_ALL_DAY)
  const accounts: string[] = []
  const people: Person[] = []
  const [here, elsewhere] = org.venues

  const setModules = (world: SeededOrg, on: boolean, ordering = on) =>
    owner.query(
      `update restro.venues
          set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
        where tenant_id = $1`,
      [world.tenantId, JSON.stringify({ ordering, reservations: on, song_requests: on })],
    )
  await setModules(org, true)
  await setModules(quiet, false)
  await setModules(half, true, false)

  /** A signed-in browser of `userId`: the session's id and the cookie that carries it. */
  const signIn = async (userId: string, tenantId: string | null, earlier = false) => {
    const id = `ses-${randomUUID()}`
    const token = randomBytes(24).toString('hex')
    await owner.query(
      `insert into restro.auth_session
         (id, token, user_id, active_organization_id, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, now() + interval '20 days',
               now() - $5::interval, now() - $5::interval)`,
      [id, token, userId, tenantId, earlier ? EARLIER : '0 minutes'],
    )
    const signature = await makeSignature(token, process.env.BETTER_AUTH_SECRET ?? '')
    return {
      id,
      userId,
      cookie: `restro.session_token=${encodeURIComponent(`${token}.${signature}`)}`,
    }
  }
  const account = async (email = '', name = 'Record person') => {
    const userId = `rec-${newId('us').slice(3)}`
    accounts.push(userId)
    await owner.query(
      'insert into restro.auth_user (id, name, email, email_verified) values ($1, $2, $3, true)',
      [userId, name, email || `${userId}@example.test`],
    )
    return userId
  }
  const membership = (userId: string, world = org) =>
    owner.query(
      `insert into restro.auth_member (id, organization_id, user_id, role)
       values ($1, $2, $3, 'member')`,
      [`mb-${userId}`, world.tenantId, userId],
    )
  const rolesOf = (world: SeededOrg) => roleRows(owner, world.tenantId, 'access-record')
  let pins = 4100
  /** A staff member of the organisation with an account and a PIN; `role` is what they hold at `venueId`. */
  const staffMember = async (role: string, venueId: string, archived = false, world = org) => {
    const userId = await account()
    await membership(userId, world)
    const id = newId('sm')
    // Whoever left has no PIN any more; what they type is nobody's.
    pins += 1
    const pin = archived ? NO_PIN : String(pins)
    await owner.query(
      `insert into restro.staff_members
         (id, tenant_id, display_name, user_id, archived_at, pin_hmac, pin_sealed, pin_set_at,
          source, actor, job_id)
       values ($1, $2, 'Record person', $3, $4, $5::text,
               case when $5::text is null then null else 'sealed' end,
               case when $5::text is null then null else now() end, $6, $7, $8)`,
      [
        id,
        world.tenantId,
        userId,
        archived ? new Date() : null,
        archived ? null : pinHmacOf(world.tenantId, pin),
        ...SEED,
      ],
    )
    await rolesOf(world).holdAtVenue(id, venueId, role)
    if (archived) {
      await owner.query(
        'update restro.role_assignments set ended_at = now() where staff_member_id = $1',
        [id],
      )
    }
    return { id, userId, pin }
  }
  /** A venue's role as the conversion leaves it, from what it held in the old form. */
  const role = (
    name: string,
    venueId: string,
    holds: readonly Permission[],
    kind: DefaultRoleKind | null = null,
    world = org,
  ) =>
    rolesOf(world).venueRole({
      venueId,
      name,
      permissions: kind === null ? holds : DEFAULT_ROLE_PERMISSIONS[kind],
      ...(kind !== null && { kind: kind === 'owner' ? 'venue_owner' : kind }),
    })
  /** Marks `sessionId` as this venue's tablet, with `staffMemberId` on it if somebody is named. */
  const tablet = async (
    sessionId: string,
    staffMemberId: string | null,
    paired: { userId: string; key: string } | null = null,
    world = org,
  ) => {
    const sharedTablet = await rolesOf(world).organizationRole('shared_tablet')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, person_staff_member_id, person_at,
          account_user_id, credential_hash, source, actor, job_id, role_id, role_holder)
       select $1, $2, $3, 'Record tablet', $4, $5::text,
              case when $5::text is null then null else now() + interval '1 day' end,
              $6, $7, $8, $9, $10, r.id, r.holder
         from restro.roles r where r.id = $11`,
      [
        newId('dv'),
        world.tenantId,
        world.venues[0].id,
        sessionId,
        staffMemberId,
        paired?.userId ?? null,
        paired === null ? null : deviceKeyHash(paired.key),
        ...SEED,
        sharedTablet,
      ],
    )
  }
  const add = (
    name: string,
    way: Way,
    signedIn: { readonly cookie: string; readonly userId: string },
    pin = NO_PIN,
    world = org,
    drawnIn = world.tenantId,
  ) => {
    const { cookie, userId } = signedIn
    people.push({ name, way, cookie, userId, pin, world, drawnIn })
  }
  /** Somebody on the tablet: the owner's account signed it in, their PIN says who they are. */
  const onTablet = async (name: string, person: { id: string; pin: string }) => {
    const session = await signIn(org.ownerId, org.tenantId)
    await tablet(session.id, person.id)
    add(name, 'tablet with a PIN', session, person.pin)
  }

  /** A tablet paired with a code: an account of its own, and the key its browser keeps. */
  const pairedTablet = async (staffMemberId: string | null) => {
    const userId = await account(
      `device-${randomBytes(12).toString('hex')}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`,
    )
    await membership(userId)
    const key = randomBytes(32).toString('base64url')
    const session = await signIn(userId, org.tenantId)
    await tablet(session.id, staffMemberId, { userId, key })
    return { userId, cookie: `${session.cookie}; ${DEVICE_KEY_COOKIE}=${key}` }
  }

  // The organisation's own people.
  for (const [name, userId] of [
    ['owner', org.ownerId],
    ['admin', org.adminId],
    ['member', org.memberId],
  ] as const) {
    add(name, 'own sign-in', await signIn(userId, org.tenantId))
    if (name === 'member') continue
    add(name, 'signed in earlier', await signIn(userId, org.tenantId, true))
  }

  // Everybody with a role at the venue.
  for (const { name, kind, holds, onPaired } of ROLES) {
    const roleId = await role(name, here.id, holds ?? [], kind ?? null)
    const person = await staffMember(roleId, here.id)
    add(name, 'own sign-in', await signIn(person.userId, org.tenantId), person.pin)
    if (name === 'venue owner' || name === 'manager') {
      add(name, 'signed in earlier', await signIn(person.userId, org.tenantId, true), person.pin)
    }
    await onTablet(name, person)
    if (onPaired) {
      add(name, 'paired tablet with a PIN', await pairedTablet(person.id), person.pin)
    }
  }

  // A manager of the other venue, and somebody who left.
  const manager = await staffMember(
    await role('manager', elsewhere.id, [], 'manager'),
    elsewhere.id,
  )
  add('manager elsewhere', 'own sign-in', await signIn(manager.userId, org.tenantId), manager.pin)
  await onTablet('manager elsewhere', manager)
  const gone = await staffMember(await role('gone', here.id, PERMISSIONS), here.id, true)
  add('left', 'own sign-in', await signIn(gone.userId, org.tenantId))
  await onTablet('left', gone)

  // Restro's team: in the organisation, which is the one its session names; there with a membership
  // of its own too; and signed in but in none yet.
  for (const [name, entered, member] of [
    ["Restro's team", true, false],
    ["Restro's team as member", true, true],
    ["Restro's team before entering", false, false],
  ] as const) {
    const userId = await account()
    await owner.query(
      `insert into restro.operators (user_id, granted_by) values ($1, 'access record')`,
      [userId],
    )
    if (member) await membership(userId)
    add(name, 'own sign-in', await signIn(userId, entered ? org.tenantId : null))
  }
  add(
    'another organisation',
    'own sign-in',
    await signIn(quiet.ownerId, quiet.tenantId),
    NO_PIN,
    org,
    quiet.tenantId,
  )
  add('nobody', 'own sign-in', { cookie: '', userId: '' })

  // One role for each permission of today, with that permission alone.
  for (const permission of PERMISSIONS) {
    const person = await staffMember(await role(permission, here.id, [permission]), here.id)
    add(permission, 'one old permission', await signIn(person.userId, org.tenantId), person.pin)
  }

  // The tablet with nobody named: marked from an owner's sign-in, and paired with a code.
  const marked = await signIn(org.ownerId, org.tenantId)
  await tablet(marked.id, null)
  add('marked', 'tablet, nobody named', marked)
  add('paired', 'tablet, nobody named', await pairedTablet(null))

  // The same question to a venue with every module off.
  add('owner', 'every module off', await signIn(quiet.ownerId, quiet.tenantId), NO_PIN, quiet)
  // Their one screen is off with its module: every page of the venue says so (#1265).
  const booth = quiet.venues[0].id
  const queue = await role('DJ', booth, ['songs.queue', 'ordering.pause'], null, quiet)
  const dj = await staffMember(queue, booth, false, quiet)
  add('DJ', 'every module off', await signIn(dj.userId, quiet.tenantId), dj.pin, quiet)

  // Staff-only, and a tablet, where no screen opens (#1305).
  const floor = await role('staff', booth, [], 'staff', quiet)
  const waiter = await staffMember(floor, booth, false, quiet)
  add('staff', 'every module off', await signIn(waiter.userId, quiet.tenantId), waiter.pin, quiet)
  const idle = await signIn(quiet.ownerId, quiet.tenantId)
  await tablet(idle.id, null, null, quiet)
  add('marked', 'every module off', idle, NO_PIN, quiet)

  // Reservations on, Ordering off, and a role that may not open the night's reservations.
  const front = half.venues[0].id
  const withoutTonight = DEFAULT_ROLE_PERMISSIONS.staff.filter((p) => p !== 'reservations.tonight')
  const host = await role('staff without Tonight', front, withoutTonight, null, half)
  const hostess = await staffMember(host, front, false, half)
  add(
    'staff without reservations.tonight',
    'ordering off',
    await signIn(hostess.userId, half.tenantId),
    hostess.pin,
    half,
  )

  return { org, quiet, half, people, accounts }
}

/** Takes the whole world out again. */
export async function removeRecordWorld(owner: pg.Pool, world: RecordWorld): Promise<void> {
  const members = [world.org, world.quiet, world.half].flatMap((o) => [
    o.ownerId,
    o.adminId,
    o.memberId,
  ])
  const everybody = [...world.accounts, ...members]
  await owner.query('delete from restro.auth_session where user_id = any($1)', [everybody])
  await owner.query('delete from restro.operators where user_id = any($1)', [everybody])
  await removeOrgs(owner, [world.org, world.quiet, world.half])
  await owner.query('delete from restro.auth_user where id = any($1)', [world.accounts])
}
