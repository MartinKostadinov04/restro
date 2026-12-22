// The read side of the people settings (#72; screens #87): a venue's roles, its staff and its
// shared devices, for someone holding `settings.roles` there. Read-only on `withTenant`. A default
// role the venue hasn't created yet is listed from the code, with no id: a command names it by
// its kind. No PIN or HMAC is ever read here; whether a person has a PIN is all that shows.
//
// What each role holds comes from `roleGrants`, the same function `grants.ts` answers with (#366),
// so the ticks the editor draws are the rights the role actually grants.

import {
  type DbPool,
  sharedDevices,
  staffAssignments,
  staffMembers,
  venueRoles,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'

import { readOrderingSettings } from '../ordering-settings'
import type { ServiceActor } from './context'
import { resolveGrants } from './grants'
import { mayRemoveWithoutRole, peopleWithoutRole, runsOrganisation } from './leaving'
import {
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_NAMES,
  type DefaultRoleKind,
  isDefaultRoleKind,
  newPermissionsOf,
  type Permission,
  roleGrants,
  roleIsEdited,
} from './permissions'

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

    const stored = await tx
      .select()
      .from(venueRoles)
      .where(and(eq(venueRoles.venueId, venue.id), isNull(venueRoles.archivedAt)))
      .orderBy(asc(venueRoles.createdAt), asc(venueRoles.id))
    const defaults: RoleView[] = DEFAULT_ROLE_KINDS.map((kind) => {
      // A venue whose row for this kind doesn't exist yet reads exactly what it would hold once a
      // command creates it: an unedited default role, straight from the code's table.
      const row = stored.find((role) => role.defaultKind === kind) ?? {
        id: null,
        name: DEFAULT_ROLE_NAMES[kind],
        defaultKind: kind,
        permissions: [],
        knownPermissions: null,
      }
      return {
        id: row.id,
        name: row.name,
        defaultKind: kind,
        readOnly: kind === 'owner',
        permissions: roleGrants(row),
        edited: roleIsEdited(row),
        newPermissions: newPermissionsOf(row),
      }
    })
    const own: RoleView[] = stored
      .filter((role) => !isDefaultRoleKind(role.defaultKind))
      .map((role) => ({
        id: role.id,
        name: role.name,
        defaultKind: null,
        readOnly: false,
        permissions: roleGrants(role),
        edited: false,
        newPermissions: [],
      }))

    const people = await tx
      .select({
        id: staffMembers.id,
        displayName: staffMembers.displayName,
        pinSetAt: staffMembers.pinSetAt,
        userId: staffMembers.userId,
        roleId: staffAssignments.roleId,
      })
      .from(staffMembers)
      .leftJoin(
        staffAssignments,
        and(
          eq(staffAssignments.staffMemberId, staffMembers.id),
          eq(staffAssignments.venueId, venue.id),
          isNull(staffAssignments.endedAt),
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
              .select({ id: staffAssignments.staffMemberId })
              .from(staffAssignments)
              .where(inArray(staffAssignments.venueId, groups))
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
  input: { readonly tenantId: string; readonly venueId: string; readonly actor: ServiceActor },
): Promise<VenueAccess> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const [venue] = await tx
      .select({ id: venues.id, archivedAt: venues.archivedAt })
      .from(venues)
      .where(eq(venues.id, input.venueId))
    if (venue === undefined) return { ok: false, code: 'venue_missing' } as const
    if (venue.archivedAt !== null) return { ok: false, code: 'venue_archived' } as const
    const grants = await resolveGrants(tx, input.tenantId, venue.id, input.actor, { quick: true })
    if (!grants.ok) return { ok: false, code: grants.code } as const
    return {
      ok: true,
      permissions: [...grants.permissions],
      device: grants.device === true,
    } as const
  })
}
