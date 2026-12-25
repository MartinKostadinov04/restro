// The permission check (D122 §7; design §5; spec #64, 12): what the actor may do at one venue,
// read in the command's own transaction, on the server only. The interface only hides what this
// would refuse anyway. It answers in the permissions the unmoved checks ask (`permissions.ts`),
// worked out from the new roles (D212); a check moved to the new list asks `access/standing.ts`,
// from the same facts.
// - Everybody holds what their roles hold: those for the whole organisation at every venue, the
//   others at their own. The Owner role holds everything, so nobody can lock the organisation out.
// - On a shared device every staff write needs the person's own PIN, and that person's role at the
//   venue decides, never the signed-in account's. A PIN never unlocks a settings permission and
//   never carries the Owner or Admin role. The one exception is a quick answer
//   (`quickOnSharedDevice`) and the Tonight read: there the tablet's own role decides.
// - A membership that has ended gives nothing (`endedAccounts`, D141, #1252): the account of a
//   person who left is `actor_unknown` at every venue, as one that was never a member.
// - Restro's team holds every permission at any venue while its grant is active (D211), and never
//   through a shared device: whosever account a tablet was paired with, it is a device.
// The roles, staff and PINs themselves are written by `staff.ts` (#72); this is only the check.

import { authMember, operators, sharedDevices, staffMembers } from '@restro/db'
import { and, eq, exists, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import { oldPermissionsOfRoles, oldPermissionsOfTablet } from './access/convert'
import { type ActorFacts, factsOf, type HeldRole, LEFT_ROLE, type ReadOnly } from './access/facts'
import type { ServiceActor } from './context'
import { isSettingsPermission, OPERATOR_PERMISSIONS, type Permission } from './permissions'

export { LEFT_ROLE, type ReadOnly } from './access/facts'

/** What the actor holds at the venue, or why the actor can't act there at all. */
export type Grants =
  | {
      readonly ok: true
      readonly permissions: ReadonlySet<Permission>
      /**
       * Whether they may read the night at all: they hold something there, though it be only the
       * permissions to see a screen, which none of the unmoved checks' own permissions stands for.
       */
      readonly reads: boolean
      /** True when a shared device's own account holds them, without a person's PIN. */
      readonly device?: true
    }
  | { readonly ok: false; readonly code: 'pin_required' | 'actor_unknown' }

const NONE: Grants = { ok: true, permissions: new Set(), reads: false }

/** True while the person is on Restro's admin team. */
export async function holdsOperatorGrant(tx: ReadOnly, userId: string): Promise<boolean> {
  const [grant] = await tx
    .select({ userId: operators.userId })
    .from(operators)
    .where(and(eq(operators.userId, userId), isNull(operators.revokedAt)))
  return grant !== undefined
}

/**
 * The accounts whose membership of the tenant has ended (D141, #1252), of `userIds` or of all its
 * members: the person left (`staff.archive`) or the account was unlinked from them, and it is no
 * live staff member's again. It holds from the moment that commits, before the row is marked, and
 * by the mark once the archived row is erased (18 months). An owner or admin is no exception (D212):
 * they are a person of the team like anybody else, and what they hold ends with it. Nor is an
 * account of Restro's team: what it holds as the team comes from its grant, not from a membership
 * (D211). One statement.
 */
export async function endedAccounts(
  tx: ReadOnly,
  tenantId: string,
  userIds?: readonly string[],
): Promise<Set<string>> {
  if (userIds?.length === 0) return new Set()
  const own = eq(staffMembers.userId, authMember.userId)
  const people = tx.select({ id: staffMembers.id }).from(staffMembers)
  const leavers = tx.select({ id: staffMembers.id }).from(staffMembers)
  const rows = await tx
    .select({
      userId: authMember.userId,
      role: authMember.role,
      /** A live staff member signs in with it. */
      staff: sql<boolean>`${exists(people.where(and(own, isNull(staffMembers.archivedAt))))}`,
      /** Somebody who signed in with it left, or it was unlinked from them. */
      left: sql<boolean>`${exists(leavers.where(and(own, isNotNull(staffMembers.archivedAt))))}`,
    })
    .from(authMember)
    .where(
      and(
        eq(authMember.organizationId, tenantId),
        ...(userIds === undefined ? [] : [inArray(authMember.userId, [...userIds])]),
      ),
    )
  const over = rows.filter(({ role, staff, left }) => !staff && (left || role === LEFT_ROLE))
  return new Set(over.map(({ userId }) => userId))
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

/** The roles that count at the venue: its own, and those for the whole organisation. */
function rolesAt(roles: readonly HeldRole[], venueId: string): HeldRole[] {
  return roles.filter((role) => role.venueId === null || role.venueId === venueId)
}

/** The person's roles that a PIN carries: never the Owner or Admin role (the plan, §3). */
function rolesByPin(roles: readonly HeldRole[]): HeldRole[] {
  return roles.filter(({ kind }) => kind !== 'owner' && kind !== 'admin')
}

const UNKNOWN: Grants = { ok: false, code: 'actor_unknown' }

/** What `actor` holds at the venue, from what was read of them. */
function grantsFrom(
  facts: ActorFacts,
  venueId: string,
  actor: Extract<ServiceActor, { kind: 'user' | 'operator' | 'staff' }>,
  quick: boolean,
): Grants {
  const { tablet, person, roles } = facts
  const held = (permissions: readonly Permission[], reads = permissions.length > 0): Grants => ({
    ok: true,
    permissions: new Set(permissions),
    reads,
  })
  switch (actor.kind) {
    case 'operator':
      return facts.team && tablet === null ? held(OPERATOR_PERMISSIONS) : UNKNOWN
    case 'staff': {
      // A PIN is entered only on a shared device of this venue.
      if (tablet?.venueId !== venueId || person === null) return UNKNOWN
      const byPin = oldPermissionsOfRoles(rolesByPin(rolesAt(roles, venueId)))
      return held(byPin.filter((key) => !isSettingsPermission(key)))
    }
    case 'user': {
      // A tablet is a device everywhere in the organisation (RR-84, D122 §7): its account may hold
      // everything, so at another venue it holds nothing, quick answers included. A PIN isn't good
      // there either, so this refuses rather than asks for one.
      if (tablet !== null && tablet.venueId !== venueId) return UNKNOWN
      if (tablet !== null && !quick) return { ok: false, code: 'pin_required' }
      if (!facts.member) return UNKNOWN
      // A quick answer on the shared device: the tablet's own role decides, whoever owns the
      // account, so a tablet signed in as an owner can't do more than a PIN could.
      if (tablet !== null) {
        const byTap = oldPermissionsOfTablet(tablet.keys).filter(
          (key) => !isSettingsPermission(key),
        )
        return { ok: true, permissions: new Set(byTap), reads: byTap.length > 0, device: true }
      }
      if (facts.ended) return UNKNOWN
      const there = rolesAt(roles, venueId)
      return held(
        oldPermissionsOfRoles(there),
        there.some((role) => role.kind === 'owner' || role.keys.length > 0),
      )
    }
  }
}

/** How a question about somebody's rights is asked. */
export interface GrantsOptions {
  /** A quick answer, which a shared device's own role may give without a PIN. */
  readonly quick?: boolean
  /** What the same request has already read of the actor. A write never passes it. */
  readonly facts?: ActorFacts | undefined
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
  options: GrantsOptions = {},
): Promise<Grants> {
  switch (actor.kind) {
    case 'guest':
    case 'system':
    case 'integration':
      return NONE
    case 'operator':
    case 'staff':
    case 'user': {
      const facts = await factsOf(tx, tenantId, actor, options.facts)
      return grantsFrom(facts, venueId, actor, options.quick === true)
    }
  }
}
