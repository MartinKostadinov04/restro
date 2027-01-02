// The read side of the people settings (#72; screens #87): a venue's roles, its staff and its
// shared devices, for someone holding `settings.roles` there. Read-only on `withTenant`. A default
// role the venue hasn't created yet is listed from the code, with no id: a command names it by
// its kind. No PIN or HMAC is ever read here; whether a person has a PIN is all that shows.
//
// The settings still speak of the old permissions, worked out from what each role holds by the same
// functions `grants.ts` answers with (#366), so the ticks the editor draws are the rights the role
// actually grants. A role for the whole organisation (Owner, Admin) is edited by no venue and is
// not among the roles here; somebody who has no other role is listed as working at no venue, so
// whoever gives roles here, and holds all they do, can give them one. A role the club made for the
// whole organisation can be had at any venue, so it is listed at each.

import {
  authUser,
  type DbPool,
  personPhones,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm'

import { PERMISSION_LIST, type PermissionKey, shippedRole, type VenueKey } from '../access'
import { readOrderingSettings } from '../ordering-settings'
import { isPhoneAccountEmail } from '../phone-account'
import { newPermissionsOfRole, standingIn } from './access'
import { oldPermissionsOfRoles } from './access/convert'
import type { ActorFacts } from './access/facts'
import type { ServiceActor } from './context'
import { type ReadOnly, resolveGrants } from './grants'
import {
  holdsEverywhere,
  mayRemoveWithoutRole,
  peopleWithoutRole,
  removesEverywhere,
} from './leaving'
import { ownersWhoCanSignIn } from './owners'
import {
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_NAMES,
  type DefaultRoleKind,
  PERMISSIONS,
  type Permission,
} from './permissions'
import { mayChangePerson, mayGive } from './power'
import { rolesHeld } from './roles-held'
import { defaultKindOf, SHIPPED_KIND } from './shipped-roles'
import { fitsATablet } from './staff'
import { type EverybodysRole, rolesOfEverybody } from './team-read'

/** One role as the settings show it. */
export interface RoleView {
  /** Null for a default role the venue hasn't created yet (name it by `defaultKind`). */
  readonly id: string | null
  readonly name: string
  readonly defaultKind: DefaultRoleKind | null
  /**
   * The owner role only: it holds every permission and nothing takes one off it, because an owner
   * who could take `settings.roles` off their own role would lock the venue out (#366). Staff and
   * Manager are ticked and unticked in place; a venue's own role always was.
   */
  readonly readOnly: boolean
  readonly permissions: readonly Permission[]
  /**
   * A default role the venue has edited: it follows its own ticks, and Reset puts the shipped ones
   * back. False on the owner's and on one the venue has never touched, which follow the code.
   */
  readonly edited: boolean
  /** Permissions Restro added after the venue's edit: unticked, and marked as new (#366). */
  readonly newPermissions: readonly Permission[]
}

/** One person working at the venue. */
export interface StaffView {
  readonly id: string
  readonly displayName: string
  /** The first role they have here; `roleIds` has every one. */
  readonly roleId: string
  readonly roleIds: readonly string[]
  readonly hasPin: boolean
  readonly pinSetAt: Date | null
  /** True when the person can sign in on their own: with an account of theirs, or on a phone. */
  readonly hasAccount: boolean
  /** True when that is an account of theirs, with an email, and not one made for their phones. */
  readonly ownAccount: boolean
  /** True when they have a phone of their own set up with a code. */
  readonly hasPhone: boolean
  /** The account (Better Auth user id) the person signs in with, or null. */
  readonly accountUserId: string | null
  /** True when a venue they have or had a role at has a Telegram group linked. */
  readonly telegramGroup: boolean
}

/** Somebody who works at no venue. */
export interface WithoutRoleView extends Omit<StaffView, 'roleId' | 'roleIds'> {
  /** Their role for the whole organisation (Owner, Admin), or null when they have no role at all. */
  readonly organizationRole: string | null
  /** The same roles one by one, for a screen to word. */
  readonly organizationRoles: readonly { readonly name: string; readonly kind: string | null }[]
  /** Whether the actor may remove them for good; `staff.archive` checks it again. */
  readonly removable: boolean
}

/** What the team's screen asks, by permission (D212). */
export const TEAM_KEYS = [
  'people.see',
  'people.edit',
  'people.give_role',
  'people.remove',
  'people.pin',
  'people.phone',
  'roles.see',
  'roles.edit',
  'devices.see',
  'devices.add',
  'devices.remove',
] as const satisfies readonly VenueKey[]

export type TeamKey = (typeof TEAM_KEYS)[number]

/** A live shared device of the venue. */
export interface DeviceView {
  readonly id: string
  readonly name: string
  readonly createdAt: Date
  /** True for the session that is asking (it can't revoke itself). */
  readonly isThisSession: boolean
  /** The role a tablet paired with a code holds; null on a browser marked shared. */
  readonly role: TabletRoleView | null
}

/** A role as a tablet's list shows it: what a command names it by, and what it is called. */
export interface TabletRoleView {
  /** Its id, or for a role nothing has made yet, its kind. */
  readonly ref: string
  readonly name: string
  readonly kind: string | null
}

/** The people settings of one venue. */
export interface StaffSettings {
  /** What the actor holds here of the team's permissions. */
  readonly may: readonly TeamKey[]
  /**
   * The roles (by id, or kind for one not made yet) whose permissions the actor holds here, and the
   * people who hold nothing the actor doesn't, at any venue: the only ones they may give, change or
   * remove.
   */
  readonly coveredRoles: ReadonlySet<string>
  /** The roles the actor may change: `roles.edit` at the role's venue, or for the organisation. */
  readonly changeableRoles: ReadonlySet<string>
  /** Of `staff` and `withoutRole`. */
  readonly coveredPeople: ReadonlySet<string>
  readonly roles: readonly RoleView[]
  readonly staff: readonly StaffView[]
  /**
   * People with no role at any venue, to give one here: those with no role at all whom the actor
   * may remove for good from here (#1252), because whoever was removed from their only venue is on
   * no venue's list; and everybody whose only role is for the whole organisation (D212).
   */
  readonly withoutRole: readonly WithoutRoleView[]
  /** How many live people hold the Owner role of the organisation. */
  readonly owners: number
  /**
   * The people here who also hold a role for the whole organisation: taking them off this venue
   * leaves their alerts and shared browsers here as they are.
   */
  readonly everywhere: ReadonlySet<string>
  /** True when the venue has a Telegram group linked for its alerts. */
  readonly telegramGroup: boolean
  readonly devices: readonly DeviceView[]
  /** The roles the actor may give a tablet here; empty without `devices.add`. */
  readonly tabletRoles: readonly TabletRoleView[]
}

/** Why the settings can't be read. */
export type StaffSettingsRefusal =
  | 'venue_missing'
  | 'venue_archived'
  | 'pin_required'
  | 'actor_unknown'
  | 'permission_denied'

type StoredRole = Pick<
  typeof roles.$inferSelect,
  'id' | 'name' | 'kind' | 'venueId' | 'permissions' | 'editedAt' | 'catalogueSeen'
>

const roleHolds = ({ kind, permissions }: Pick<StoredRole, 'kind' | 'permissions'>) =>
  oldPermissionsOfRoles([{ kind, keys: permissions }])

/**
 * The permissions Restro added after the club last edited this role: on the list now and not held.
 * None on a role as Restro ships it, which got them with everything else. `since` says from which
 * version of the list a permission is there.
 */
export function addedSince(
  role: Pick<StoredRole, 'kind' | 'permissions' | 'editedAt' | 'catalogueSeen'>,
  since = (key: PermissionKey): number => PERMISSION_LIST[key].since,
): Permission[] {
  if (role.editedAt === null) return []
  const held = new Set(roleHolds(role))
  return PERMISSIONS.filter(
    (permission) =>
      !held.has(permission) &&
      newPermissionsOfRole([permission]).some((key) => since(key) > role.catalogueSeen),
  )
}

/**
 * The venue's roles, staff and shared devices: for an actor who may see any of them, and only those
 * they may see.
 */
export async function readStaffSettings(
  pool: DbPool,
  input: { readonly tenantId: string; readonly venueId: string; readonly actor: ServiceActor },
): Promise<
  | { readonly ok: true; readonly settings: StaffSettings }
  | { readonly ok: false; readonly code: StaffSettingsRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const [venue] = await tx
      .select({ id: venues.id, archivedAt: venues.archivedAt })
      .from(venues)
      .where(eq(venues.id, input.venueId))
    if (venue === undefined) return { ok: false, code: 'venue_missing' } as const
    if (venue.archivedAt !== null) return { ok: false, code: 'venue_archived' } as const
    const grants = await resolveGrants(tx, input.tenantId, venue.id, input.actor)
    if (!grants.ok) return { ok: false, code: grants.code } as const
    // As if they had just signed in: a button asks for that itself when it is pressed.
    const now = new Date()
    const standing = await standingIn(tx, { ...input, signedInAt: now, now })
    const may = TEAM_KEYS.filter((key) => standing.access.holds(key, { venueId: venue.id }))
    const sees = new Set<TeamKey>(may)
    if (!sees.has('people.see') && !sees.has('roles.see') && !sees.has('devices.see')) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const covers = (keys: readonly string[]) => mayGive(standing, [{ venueId: venue.id, keys }])

    const held = await rolesOfEverybody(tx)
    const stored: StoredRole[] = await tx
      .select()
      .from(roles)
      .where(
        and(
          or(eq(roles.venueId, venue.id), isNull(roles.venueId)),
          or(isNull(roles.kind), inArray(roles.kind, Object.values(SHIPPED_KIND))),
          isNull(roles.archivedAt),
        ),
      )
      .orderBy(asc(roles.createdAt), asc(roles.id))
    const defaults: RoleView[] = DEFAULT_ROLE_KINDS.map((defaultKind) => {
      const kind = SHIPPED_KIND[defaultKind]
      // A default role keeps the name Restro gives it. One the venue doesn't have yet reads as what
      // it would hold once a command creates it.
      const common = {
        name: DEFAULT_ROLE_NAMES[defaultKind],
        defaultKind,
        readOnly: defaultKind === 'owner',
      }
      // The venue's own, where it had changed one before they were joined, or the organisation's.
      const ofKind = stored.filter((role) => role.kind === kind)
      const row = ofKind.find(({ venueId }) => venueId === venue.id) ?? ofKind[0]
      if (row === undefined) {
        const permissions = roleHolds({ kind, permissions: [...shippedRole(kind).permissions] })
        return { id: null, ...common, permissions, edited: false, newPermissions: [] }
      }
      return {
        id: row.id,
        ...common,
        permissions: roleHolds(row),
        edited: defaultKind !== 'owner' && row.editedAt !== null,
        newPermissions: defaultKind === 'owner' ? [] : addedSince(row),
      }
    })
    const own: RoleView[] = stored
      // Where the venue has a Staff role of its own, the organisation's shows once somebody here has it.
      .filter(
        ({ id, kind }) =>
          defaultKindOf(kind) === null ||
          (!defaults.some((role) => role.id === id) &&
            [...held.values()].some((has) =>
              has.some(({ roleId, venueId }) => roleId === id && venueId === venue.id),
            )),
      )
      .map((role) => ({
        id: role.id,
        name: role.name,
        defaultKind: null,
        readOnly: false,
        permissions: roleHolds(role),
        edited: false,
        newPermissions: [],
      }))

    const people = await tx
      .select({
        id: staffMembers.id,
        displayName: staffMembers.displayName,
        pinSetAt: staffMembers.pinSetAt,
        userId: staffMembers.userId,
        email: authUser.email,
      })
      .from(staffMembers)
      .leftJoin(authUser, eq(authUser.id, staffMembers.userId))
      .where(isNull(staffMembers.archivedAt))
      .orderBy(asc(staffMembers.displayName), asc(staffMembers.id))
    // The venues with a Telegram group, and who has or had a role there: Restro takes nobody out
    // of a group, so the screen says who may still be in one.
    const groups = (
      await tx
        .select({ id: venues.id, settings: venues.settings })
        .from(venues)
        .where(isNull(venues.archivedAt))
    ).flatMap((row) => (readOrderingSettings(row.settings).telegramChatId === null ? [] : [row.id]))
    const inGroups = new Set(
      groups.length === 0
        ? []
        : (
            await tx
              .select({ id: roleAssignments.staffMemberId })
              .from(roleAssignments)
              .where(inArray(roleAssignments.venueId, groups))
          ).map((row) => row.id),
    )
    const without = await peopleWithoutRole(tx)
    const holders = new Map(
      [...held].filter(([, has]) => has.some(({ venueId }) => venueId === null)),
    )
    const worksAtAVenue = (has: readonly EverybodysRole[]) =>
      has.some(({ venueId, deleted }) => venueId !== null && !deleted)
    const nowhere = [...holders.values()].some((has) => !worksAtAVenue(has))
    const everywhere = removesEverywhere(standing)
    const ends = sees.has('people.remove') && everywhere && nowhere
    const ableOwners = ends ? await ownersWhoCanSignIn(tx, input.tenantId) : []
    const staff: StaffView[] = []
    const withoutRole: WithoutRoleView[] = []
    const withPhone = new Set(
      (
        await tx
          .select({ id: personPhones.staffMemberId })
          .from(personPhones)
          .where(isNull(personPhones.revokedAt))
      ).map(({ id }) => id),
    )
    for (const person of people) {
      const ownAccount = person.email !== null && !isPhoneAccountEmail(person.email)
      const shown = {
        id: person.id,
        displayName: person.displayName,
        hasPin: person.pinSetAt !== null,
        pinSetAt: person.pinSetAt,
        // The account made for somebody's phones stays when the last of them ends, and opens nothing.
        hasAccount: ownAccount || withPhone.has(person.id),
        ownAccount,
        hasPhone: withPhone.has(person.id),
        accountUserId: person.userId,
        telegramGroup: inGroups.has(person.id),
      }
      const has = held.get(person.id) ?? []
      const roleIds = has.flatMap((role) => (role.venueId === venue.id ? [role.roleId] : []))
      const [roleId] = roleIds
      if (roleId !== undefined) {
        staff.push({ ...shown, roleId, roleIds })
        continue
      }
      if (holders.has(person.id) && !worksAtAVenue(has)) {
        const wide = has.filter(({ venueId }) => venueId === null)
        withoutRole.push({
          ...shown,
          organizationRole: wide.map(({ name }) => name).join(', '),
          organizationRoles: wide.map(({ name, kind }) => ({ name, kind })),
          removable:
            ends &&
            mayChangePerson(standing, has) &&
            (!wide.some(({ kind }) => kind === 'owner') ||
              ableOwners.some((userId) => userId !== person.userId)),
        })
        continue
      }
      const last = without.get(person.id)
      if (last === undefined) continue
      // A role at a deleted venue counts here as for everything else.
      const reaches = (key: 'people.remove' | 'people.phone') => {
        const wide = holdsEverywhere(standing, key)
        const answer = mayRemoveWithoutRole(last, {
          venueId: venue.id,
          may: sees.has(key),
          holdsAll: (keys) => standing.holdsAllOf([{ venueId: venue.id, keys }]),
          everywhere: wide,
        })
        return answer === 'yes' && mayChangePerson(standing, has) && (wide || has.length === 0)
      }
      // Removed, or for a phone they still have, for whoever may end it.
      const removable = reaches('people.remove')
      if (removable || (withPhone.has(person.id) && reaches('people.phone')))
        withoutRole.push({
          ...shown,
          organizationRole: null,
          organizationRoles: [],
          removable,
        })
    }

    const sessionId = 'sessionId' in input.actor ? input.actor.sessionId : null
    const devices = await tx
      .select({
        id: sharedDevices.id,
        name: sharedDevices.name,
        createdAt: sharedDevices.createdAt,
        sessionId: sharedDevices.sessionId,
        roleId: sharedDevices.roleId,
        roleName: roles.name,
        roleKind: roles.kind,
      })
      .from(sharedDevices)
      .leftJoin(roles, eq(roles.id, sharedDevices.roleId))
      .where(and(eq(sharedDevices.venueId, venue.id), isNull(sharedDevices.revokedAt)))
      .orderBy(asc(sharedDevices.createdAt), asc(sharedDevices.id))

    const storedKeys = (role: RoleView): readonly string[] => {
      const row = stored.find((one) => one.id === role.id)
      if (row !== undefined) return row.permissions
      return shippedRole(SHIPPED_KIND[role.defaultKind as DefaultRoleKind]).permissions
    }
    const listed = [...defaults, ...own]
    const coveredRoles = new Set(
      listed
        .filter((role) => covers(storedKeys(role)))
        .map((role) => role.id ?? role.defaultKind ?? ''),
    )
    const changeableRoles = new Set(
      listed
        .filter(({ id, readOnly }) => {
          const venueId = stored.find((one) => one.id === id)?.venueId ?? null
          return !readOnly && standing.holdsAllOf([{ venueId, keys: ['roles.edit'] }])
        })
        .map((role) => role.id ?? role.defaultKind ?? ''),
    )
    const seesPeople = sees.has('people.see')
    const tabletRoles = sees.has('devices.add') ? await rolesForTablet(tx, venue.id, covers) : []

    return {
      ok: true,
      settings: {
        may,
        coveredRoles,
        changeableRoles,
        coveredPeople: new Set(
          [...staff, ...withoutRole].flatMap(({ id }) =>
            mayChangePerson(standing, held.get(id) ?? []) ? [id] : [],
          ),
        ),
        roles: seesPeople || sees.has('roles.see') ? listed : [],
        staff: seesPeople ? staff : [],
        withoutRole: seesPeople ? withoutRole : [],
        owners: [...holders.values()].filter((has) => has.some(({ kind }) => kind === 'owner'))
          .length,
        everywhere: new Set(holders.keys()),
        telegramGroup: groups.includes(venue.id),
        devices: (sees.has('devices.see') ? devices : []).map((device) => ({
          id: device.id,
          name: device.name,
          createdAt: device.createdAt,
          isThisSession: device.sessionId === sessionId,
          role:
            device.roleId === null || device.roleName === null
              ? null
              : { ref: device.roleId, name: device.roleName, kind: device.roleKind },
        })),
        tabletRoles,
      },
    } as const
  })
}

/**
 * The roles a tablet of this venue may be given by somebody who holds what `covers` says: the
 * venue's and the organisation's, and the default ones nothing has made yet, named by their kind.
 */
async function rolesForTablet(
  tx: ReadOnly,
  venueId: string,
  covers: (keys: readonly string[]) => boolean,
): Promise<TabletRoleView[]> {
  const stored = await tx
    .select()
    .from(roles)
    .where(and(or(eq(roles.venueId, venueId), isNull(roles.venueId)), isNull(roles.archivedAt)))
    .orderBy(asc(roles.createdAt), asc(roles.id))
  const unmade = (['shared_tablet', 'staff', 'manager'] as const)
    .filter((kind) => !stored.some((role) => role.kind === kind))
    .filter((kind) => covers(shippedRole(kind).permissions))
    .map((kind) => ({ ref: kind, name: shippedRole(kind).name, kind }))
  const made = stored
    .filter((role) => fitsATablet(role, venueId) && covers(role.permissions))
    .map((role) => ({ ref: role.id, name: role.name, kind: role.kind }))
  return [...unmade, ...made].sort(
    (a, b) => Number(b.kind === 'shared_tablet') - Number(a.kind === 'shared_tablet'),
  )
}

/** What an actor holds at a venue, for the settings tab to decide which sections it draws. */
export type VenueAccess =
  | {
      readonly ok: true
      readonly permissions: readonly Permission[]
      /** True on a shared device, where settings never open (D122 §7). */
      readonly device: boolean
    }
  | { readonly ok: false; readonly code: StaffSettingsRefusal }

/**
 * What `actor` holds at the venue (read-only): the Settings tab draws only the sections its person
 * may use, and tells a shared device that settings need its own sign-in. Every command checks the
 * rights again inside its transaction.
 */
export async function readVenueAccess(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly actor: ServiceActor
    /** What the same request has already read of the actor. */
    readonly facts?: ActorFacts | undefined
  },
): Promise<VenueAccess> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const [venue] = await tx
      .select({ id: venues.id, archivedAt: venues.archivedAt })
      .from(venues)
      .where(eq(venues.id, input.venueId))
    if (venue === undefined) return { ok: false, code: 'venue_missing' } as const
    if (venue.archivedAt !== null) return { ok: false, code: 'venue_archived' } as const
    const grants = await resolveGrants(tx, input.tenantId, venue.id, input.actor, {
      quick: true,
      facts: input.facts,
    })
    if (!grants.ok) return { ok: false, code: grants.code } as const
    return {
      ok: true,
      permissions: [...grants.permissions],
      device: grants.device === true,
    } as const
  })
}

/**
 * Why no Telegram link may be made at this venue for this person, or null. They must have a role
 * here, and whoever makes the link must hold everything the person does, at every venue and for the
 * whole organisation, as unlinking asks (`mayChangePerson`); anybody makes their own. Whether they may
 * change the alert settings at all is `settings.alerts`, which the caller has asked already.
 */
export async function refusalToLinkTelegram(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly actor: ServiceActor
    readonly signedInAt?: Date | undefined
    readonly staffMemberId: string
  },
): Promise<'staff_missing' | 'permission_denied' | null> {
  const { tenantId, venueId, actor, signedInAt, staffMemberId } = input
  return withTenant(pool, tenantId, async (tx) => {
    const held = await rolesHeld(tx, staffMemberId)
    if (!held.some((role) => role.venueId === venueId)) return 'staff_missing'
    const [person] = await tx
      .select({ userId: staffMembers.userId })
      .from(staffMembers)
      .where(eq(staffMembers.id, staffMemberId))
    if (actor.kind === 'user' && person?.userId === actor.userId) return null
    const standing = await standingIn(tx, { tenantId, actor, signedInAt })
    return mayChangePerson(standing, held) ? null : 'permission_denied'
  })
}
