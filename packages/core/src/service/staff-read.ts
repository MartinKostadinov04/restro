// The read side of the people settings (#72; screens #87): a venue's roles, its staff and its
// shared devices, for someone holding `settings.roles` there. Read-only on `withTenant`. A default
// role the venue hasn't created yet is listed from the code, with no id: a command names it by
// its kind. No PIN or HMAC is ever read here; whether a person has a PIN is all that shows.
//
// The settings still speak of the old permissions, worked out from what each role holds by the same
// functions `grants.ts` answers with (#366), so the ticks the editor draws are the rights the role
// actually grants. A role for the whole organisation (Owner, Admin) is edited by no venue and is
// not listed here, nor is somebody who has no other role.

import {
  type DbPool,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'

import { PERMISSION_LIST, type PermissionKey, shippedRole } from '../access'
import { readOrderingSettings } from '../ordering-settings'
import { newPermissionsOfRole } from './access'
import { oldPermissionsOfRoles } from './access/convert'
import type { ActorFacts } from './access/facts'
import type { ServiceActor } from './context'
import { resolveGrants } from './grants'
import { mayRemoveWithoutRole, peopleWithoutRole, runsOrganisation } from './leaving'
import {
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_NAMES,
  type DefaultRoleKind,
  PERMISSIONS,
  type Permission,
} from './permissions'
import { defaultKindOf, SHIPPED_KIND } from './shipped-roles'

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
  readonly roleId: string
  readonly hasPin: boolean
  readonly pinSetAt: Date | null
  /** True when the person has their own sign-in. */
  readonly hasAccount: boolean
  /** The account (Better Auth user id) the person signs in with, or null. */
  readonly accountUserId: string | null
  /** True when a venue they have or had a role at has a Telegram group linked. */
  readonly telegramGroup: boolean
}

/** A live shared device of the venue. */
export interface DeviceView {
  readonly id: string
  readonly name: string
  readonly createdAt: Date
  /** True for the session that is asking (it can't revoke itself). */
  readonly isThisSession: boolean
}

/** The people settings of one venue. */
export interface StaffSettings {
  readonly roles: readonly RoleView[]
  readonly staff: readonly StaffView[]
  /**
   * People with no role at any venue whom the actor may remove for good from here, or give a role
   * here again (#1252): whoever was removed from their only venue is on no venue's list.
   */
  readonly withoutRole: readonly Omit<StaffView, 'roleId'>[]
  /** How many live people hold the Owner role of the organisation. */
  readonly owners: number
  /**
   * The people here who also hold a role for the whole organisation: taking them off this venue
   * leaves their alerts and shared browsers here as they are.
   */
  readonly everywhere: ReadonlySet<string>
  /**
   * Who already signs in with which account, by account: everybody in the organisation, also who
   * is on no list here, because an account belongs to one person.
   */
  readonly accountHolders: ReadonlyMap<string, string>
  /** True when the venue has a Telegram group linked for its alerts. */
  readonly telegramGroup: boolean
  readonly devices: readonly DeviceView[]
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
  'id' | 'name' | 'kind' | 'permissions' | 'editedAt' | 'catalogueSeen'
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

/** The venue's roles, staff and shared devices, for an actor holding `settings.roles` there. */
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
    if (!grants.permissions.has('settings.roles')) {
      return { ok: false, code: 'permission_denied' } as const
    }

    const stored: StoredRole[] = await tx
      .select()
      .from(roles)
      .where(and(eq(roles.venueId, venue.id), isNull(roles.archivedAt)))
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
      const row = stored.find((role) => role.kind === kind)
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
      .filter((role) => defaultKindOf(role.kind) === null)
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
        roleId: roleAssignments.roleId,
      })
      .from(staffMembers)
      .leftJoin(
        roleAssignments,
        and(
          eq(roleAssignments.staffMemberId, staffMembers.id),
          eq(roleAssignments.venueId, venue.id),
          isNull(roleAssignments.endedAt),
        ),
      )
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
    const runs = without.size > 0 && (await runsOrganisation(tx, input.tenantId, input.actor))
    const staff: StaffView[] = []
    const withoutRole: Omit<StaffView, 'roleId'>[] = []
    for (const person of people) {
      const shown = {
        id: person.id,
        displayName: person.displayName,
        hasPin: person.pinSetAt !== null,
        pinSetAt: person.pinSetAt,
        hasAccount: person.userId !== null,
        accountUserId: person.userId,
        telegramGroup: inGroups.has(person.id),
      }
      if (person.roleId !== null) {
        staff.push({ ...shown, roleId: person.roleId })
        continue
      }
      const last = without.get(person.id)
      if (last === undefined) continue
      const answer = mayRemoveWithoutRole(last, {
        venueId: venue.id,
        permissions: grants.permissions,
        runsOrganisation: runs,
      })
      if (answer === 'yes') withoutRole.push(shown)
    }

    const whole = await tx
      .select({ id: roleAssignments.staffMemberId, kind: roles.kind })
      .from(roleAssignments)
      .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
      .innerJoin(staffMembers, eq(staffMembers.id, roleAssignments.staffMemberId))
      .where(
        and(
          isNull(roleAssignments.venueId),
          isNull(roleAssignments.endedAt),
          isNull(staffMembers.archivedAt),
        ),
      )

    const sessionId = 'sessionId' in input.actor ? input.actor.sessionId : null
    const devices = await tx
      .select({
        id: sharedDevices.id,
        name: sharedDevices.name,
        createdAt: sharedDevices.createdAt,
        sessionId: sharedDevices.sessionId,
      })
      .from(sharedDevices)
      .where(and(eq(sharedDevices.venueId, venue.id), isNull(sharedDevices.revokedAt)))
      .orderBy(asc(sharedDevices.createdAt), asc(sharedDevices.id))

    return {
      ok: true,
      settings: {
        roles: [...defaults, ...own],
        staff,
        withoutRole,
        owners: new Set(whole.flatMap((held) => (held.kind === 'owner' ? [held.id] : []))).size,
        everywhere: new Set(whole.map((held) => held.id)),
        accountHolders: new Map(
          people.flatMap(({ userId, displayName }) =>
            userId === null ? [] : [[userId, displayName]],
          ),
        ),
        telegramGroup: groups.includes(venue.id),
        devices: devices.map((device) => ({
          id: device.id,
          name: device.name,
          createdAt: device.createdAt,
          isThisSession: device.sessionId === sessionId,
        })),
      },
    } as const
  })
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
