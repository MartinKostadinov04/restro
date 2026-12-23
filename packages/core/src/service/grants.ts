// The permission check (D122 §7; design §5; spec #64, 12): what the actor may do at one venue,
// read in the command's own transaction, on the server only. The interface only hides what this
// would refuse anyway.
// - An organisation's owner or admin (`auth_member.role`) holds every permission at every venue,
//   implicitly, so nobody can lock the organisation out.
// - Anyone else holds their venue role's permissions, through their one assignment at the venue,
//   as `roleGrants` reads them — the one authority, which the role editor reads too (#366): a
//   default role the venue has never edited holds what the code's table says, an edited one holds
//   its own ticks, and the owner's holds everything whatever its row says.
// - On a shared device every staff write needs the person's own PIN, and that person's role
//   decides, never the signed-in account's. A PIN never unlocks a settings permission. The one
//   exception is a quick answer (`quickOnSharedDevice`) and the Tonight read: the device's own
//   account holds what the Staff default role holds.
// - A membership that has ended gives nothing (`endedAccounts`, D141, #1252): the account of a
//   person who left is `actor_unknown` at every venue, as one that was never a member.
// - Restro's team holds every permission at any venue while its grant is active (D211), and never
//   through a shared device: whosever account a tablet was paired with, it is a device.
// The roles, staff and PINs themselves are written by `staff.ts` (#72); this is only the check.

import {
  authMember,
  operators,
  sharedDevices,
  staffAssignments,
  staffMembers,
  venueRoles,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import type { ServiceActor } from './context'
import {
  DEFAULT_ROLE_PERMISSIONS,
  isSettingsPermission,
  OPERATOR_PERMISSIONS,
  PERMISSIONS,
  type Permission,
  roleGrants,
} from './permissions'

/** The read side of a transaction: the check never writes. */
export type ReadOnly = Pick<WriteTx, 'select'>

/** What the actor holds at the venue, or why the actor can't act there at all. */
export type Grants =
  | {
      readonly ok: true
      readonly permissions: ReadonlySet<Permission>
      /** True when a shared device's own account holds them, without a person's PIN. */
      readonly device?: true
    }
  | { readonly ok: false; readonly code: 'pin_required' | 'actor_unknown' }

const NONE: Grants = { ok: true, permissions: new Set() }

/** True while the person is on Restro's admin team. */
export async function holdsOperatorGrant(tx: ReadOnly, userId: string): Promise<boolean> {
  const [grant] = await tx
    .select({ userId: operators.userId })
    .from(operators)
    .where(and(eq(operators.userId, userId), isNull(operators.revokedAt)))
  return grant !== undefined
}

/** The organisation roles that hold every venue permission. */
const ALL_PERMISSION_ROLES = ['owner', 'admin'] as const

/** Which of those a Better Auth role text names (it may join several with commas). */
export function rolesOfMembership(role: string): (typeof ALL_PERMISSION_ROLES)[number][] {
  const named = role.split(',').map((part) => part.trim().toLowerCase())
  return ALL_PERMISSION_ROLES.filter((part) => named.includes(part))
}

/** True for a role text naming an owner or admin. */
export function holdsEverything(role: string): boolean {
  return rolesOfMembership(role).length > 0
}

/**
 * What `auth_member.role` says of a membership that has ended (#1252). The app may not delete a
 * membership row (D83), so the web app marks it once the person has left (`finishLeaving`).
 */
export const LEFT_ROLE = 'left'

/** What decides whether a membership has ended, as columns of one `auth_member` read. */
export function endedColumns(tx: ReadOnly) {
  const own = eq(staffMembers.userId, authMember.userId)
  return {
    userId: authMember.userId,
    role: authMember.role,
    /** A live staff member signs in with it. */
    staff: sql<boolean>`${exists(
      tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(own, isNull(staffMembers.archivedAt))),
    )}`,
    /** Somebody who signed in with it left, or it was unlinked from them. */
    left: sql<boolean>`${exists(
      tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(own, isNotNull(staffMembers.archivedAt))),
    )}`,
  }
}

/** Whether the membership those columns describe has ended (see `endedAccounts`). */
export function hasEnded(row: {
  readonly role: string
  readonly staff: boolean
  readonly left: boolean
}): boolean {
  return !holdsEverything(row.role) && !row.staff && (row.left || row.role === LEFT_ROLE)
}

/**
 * The accounts whose membership of the tenant has ended (D141, #1252), of `userIds` or of all its
 * members: the person left (`staff.archive`) or the account was unlinked from them, and it is no
 * live staff member's again. It holds from the moment that commits, before the row is marked, and
 * by the mark once the archived row is erased (18 months). Never an owner or admin, whose
 * membership is not a staff member's. An account of Restro's team is no exception: what it holds
 * as the team comes from its grant, not from a membership (D211). One statement.
 */
export async function endedAccounts(
  tx: ReadOnly,
  tenantId: string,
  userIds?: readonly string[],
): Promise<Set<string>> {
  if (userIds?.length === 0) return new Set()
  const rows = await tx
    .select(endedColumns(tx))
    .from(authMember)
    .where(
      and(
        eq(authMember.organizationId, tenantId),
        ...(userIds === undefined ? [] : [inArray(authMember.userId, [...userIds])]),
      ),
    )
  return new Set(rows.filter(hasEnded).map((row) => row.userId))
}

/**
 * The venue whose live shared device is signed in with `sessionId`, or null. A session is at most
 * one live device of an organisation (`shared_devices_session_unique`).
 */
export async function sharedDeviceVenueOf(
  tx: ReadOnly,
  tenantId: string,
  sessionId: string,
): Promise<string | null> {
  const [device] = await tx
    .select({ venueId: sharedDevices.venueId })
    .from(sharedDevices)
    .where(
      and(
        eq(sharedDevices.tenantId, tenantId),
        eq(sharedDevices.sessionId, sessionId),
        isNull(sharedDevices.revokedAt),
      ),
    )
  return device?.venueId ?? null
}

/** Whether a sign-in acts as Restro's team in the tenant: a live grant, and no live shared device. */
export async function operatorMayAct(
  tx: ReadOnly,
  tenantId: string,
  signIn: { readonly userId: string; readonly sessionId: string },
): Promise<boolean> {
  if (!(await holdsOperatorGrant(tx, signIn.userId))) return false
  return (await sharedDeviceVenueOf(tx, tenantId, signIn.sessionId)) === null
}

/** The permissions of a staff member's live assignment at the venue; none without one. */
async function assignedPermissions(
  tx: ReadOnly,
  venueId: string,
  staffMemberId: string,
): Promise<Permission[]> {
  const [role] = await tx
    .select({
      permissions: venueRoles.permissions,
      knownPermissions: venueRoles.knownPermissions,
      defaultKind: venueRoles.defaultKind,
    })
    .from(staffAssignments)
    .innerJoin(venueRoles, eq(venueRoles.id, staffAssignments.roleId))
    .where(
      and(
        eq(staffAssignments.staffMemberId, staffMemberId),
        eq(staffAssignments.venueId, venueId),
        isNull(staffAssignments.endedAt),
        eq(venueRoles.venueId, venueId),
        isNull(venueRoles.archivedAt),
      ),
    )
  if (role === undefined) return []
  // `roleGrants` and nothing else: what a person may do here is what the role editor shows (#366).
  return roleGrants(role)
}

/**
 * What `actor` holds at `venueId` in tenant `tenantId`. Guests and the worker hold no venue
 * permission (their commands declare none).
 */
export async function resolveGrants(
  tx: ReadOnly,
  tenantId: string,
  venueId: string,
  actor: ServiceActor,
  options: { readonly quick?: boolean } = {},
): Promise<Grants> {
  switch (actor.kind) {
    case 'guest':
    case 'system':
    case 'integration':
      return NONE
    case 'operator':
      return (await operatorMayAct(tx, tenantId, actor))
        ? { ok: true, permissions: new Set(OPERATOR_PERMISSIONS) }
        : { ok: false, code: 'actor_unknown' }
    case 'staff': {
      // A PIN is entered only on a shared device of this venue.
      if ((await sharedDeviceVenueOf(tx, tenantId, actor.sessionId)) !== venueId) {
        return { ok: false, code: 'actor_unknown' }
      }
      const [member] = await tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(eq(staffMembers.id, actor.staffMemberId), isNull(staffMembers.archivedAt)))
      if (member === undefined) return { ok: false, code: 'actor_unknown' }
      const held = await assignedPermissions(tx, venueId, member.id)
      return { ok: true, permissions: new Set(held.filter((p) => !isSettingsPermission(p))) }
    }
    case 'user': {
      // A tablet is a device everywhere in the organisation (RR-84, D122 §7): its account may hold
      // everything, so at another venue it holds nothing, quick answers included. A PIN isn't good
      // there either, so this refuses rather than asks for one.
      const deviceVenue = await sharedDeviceVenueOf(tx, tenantId, actor.sessionId)
      if (deviceVenue !== null && deviceVenue !== venueId) {
        return { ok: false, code: 'actor_unknown' }
      }
      const onDevice = deviceVenue !== null
      if (onDevice && options.quick !== true) return { ok: false, code: 'pin_required' }
      const [membership] = await tx
        .select({ role: authMember.role })
        .from(authMember)
        .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, actor.userId)))
      if (membership === undefined) return { ok: false, code: 'actor_unknown' }
      // A quick answer on the shared device: the device's account holds what Staff hold, whoever
      // owns the account, so a tablet signed in as an owner can't do more than a PIN could.
      if (onDevice) {
        const held = DEFAULT_ROLE_PERMISSIONS.staff.filter((p) => !isSettingsPermission(p))
        return { ok: true, permissions: new Set(held), device: true }
      }
      if (holdsEverything(membership.role)) return { ok: true, permissions: new Set(PERMISSIONS) }
      const [member] = await tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(eq(staffMembers.userId, actor.userId), isNull(staffMembers.archivedAt)))
      if (member === undefined) {
        const ended = await endedAccounts(tx, tenantId, [actor.userId])
        return ended.size > 0 ? { ok: false, code: 'actor_unknown' } : NONE
      }
      return { ok: true, permissions: new Set(await assignedPermissions(tx, venueId, member.id)) }
    }
  }
}
