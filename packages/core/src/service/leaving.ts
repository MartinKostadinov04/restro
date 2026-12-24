// Leaving (D141, #1252): the parts of `staff.archive` and
// `staff.unassign` (staff.ts) that end what a person's own account has here, and the one question the
// web app asks of every sign-in.
//
// Access ends first. The commands end everything of ours in one transaction, and from its commit
// the account's membership gives nothing (`endedAccounts` in grants.ts), whatever Better Auth's
// tables still say. The sessions are Better Auth's rows, which the service path does not write
// (`write-targets.test.ts`), so the web app deletes them right after. If that fails the person is
// already out, and the next request of theirs, or the same removal asked again, finishes it.
import {
  authMember,
  authSession,
  pushSubscriptions,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  venues,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm'

import type { ShippedRole } from '../access'
import { newId } from '../ids'
import { oldPermissionsOfRoles } from './access/convert'
import { type ActorFacts, factsOf, readFacts } from './access/facts'
import type { ServiceActor } from './context'
import type { ServiceTx } from './definition'
import { endedAccounts } from './grants'
import type { Permission } from './permissions'

/** The account a staff member signs in with, and what it is in the organisation. */
export interface StaffAccount {
  readonly userId: string
  /** Whether the account is a member of the organisation at all. */
  readonly member: boolean
}

/** The staff member's own account, or null when they have none (a PIN only). */
export async function accountOfStaff(
  stx: ServiceTx,
  staffMemberId: string,
): Promise<StaffAccount | null> {
  const [row] = await stx.tx
    .select({ userId: staffMembers.userId, membership: authMember.id })
    .from(staffMembers)
    .leftJoin(
      authMember,
      and(
        eq(authMember.userId, staffMembers.userId),
        eq(authMember.organizationId, staffMembers.tenantId),
      ),
    )
    .where(eq(staffMembers.id, staffMemberId))
  if (row === undefined || row.userId === null) return null
  return { userId: row.userId, member: row.membership !== null }
}

/** True when the account's membership has ended, read in this command's own transaction. */
export async function membershipIsEnded(stx: ServiceTx, account: StaffAccount): Promise<boolean> {
  if (!account.member) return true
  return (await endedAccounts(stx.tx, stx.tenantId, [account.userId])).has(account.userId)
}

/** Locks every live venue of the organisation `FOR UPDATE`, in id order, and returns their ids. */
export async function lockLiveVenuesOf(stx: ServiceTx): Promise<string[]> {
  const rows = await stx.tx
    .select({ id: venues.id })
    .from(venues)
    .where(isNull(venues.archivedAt))
    .orderBy(asc(venues.id))
    .for('update')
  return rows.map((row) => row.id)
}

/**
 * The live shared devices signed in with one of the account's own sessions: at this venue
 * (`here`), or anywhere in the organisation. A tablet paired with a code has an account of its own
 * and is never among them.
 */
export async function markedDevicesOf(
  stx: ServiceTx,
  userId: string,
  here: boolean,
): Promise<string[]> {
  const rows = await stx.tx
    .select({ id: sharedDevices.id })
    .from(sharedDevices)
    .innerJoin(authSession, eq(authSession.id, sharedDevices.sessionId))
    .where(
      and(
        eq(authSession.userId, userId),
        isNull(sharedDevices.revokedAt),
        isNull(sharedDevices.accountUserId),
        ...(here ? [eq(sharedDevices.venueId, stx.venueId)] : []),
      ),
    )
  return rows.map((row) => row.id)
}

/** Ends the account's installed devices for alerts in this organisation; how many there were. */
export async function endPhonesOf(stx: ServiceTx, userId: string): Promise<number> {
  const ended = await stx.tx
    .update(pushSubscriptions)
    .set({ revokedAt: sql`now()`, ...stx.provenance, updatedAt: sql`now()` })
    .where(and(eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt)))
    .returning({ endpointHash: pushSubscriptions.endpointHash })
  return ended.length
}

/**
 * Keeps an unlinked account's membership ended (#1252). The person stays, with no account or another
 * one, so nothing on their own row says the old account was theirs: an archived staff row of its own
 * does, which `endedAccounts` reads and which is erased like any other (18 months). It keeps the
 * person's name, by which the Log goes on calling the account (`staffNames`); unlinked from the
 * same name again, no second row is needed.
 */
export async function keepAccountEnded(
  stx: ServiceTx,
  input: { readonly userId: string; readonly displayName: string; readonly retainUntil: Date },
): Promise<void> {
  const [before] = await stx.tx
    .select({ name: staffMembers.displayName })
    .from(staffMembers)
    .where(and(eq(staffMembers.userId, input.userId), isNotNull(staffMembers.archivedAt)))
    .orderBy(desc(staffMembers.archivedAt), asc(staffMembers.id))
    .limit(1)
  if (before?.name === input.displayName) return
  await stx.tx.insert(staffMembers).values({
    id: newId('sm'),
    tenantId: stx.tenantId,
    displayName: input.displayName,
    userId: input.userId,
    archivedAt: stx.now,
    retainUntil: input.retainUntil,
    ...stx.provenance,
  })
}

/** The role a person held last, now that they have none: where, and what it holds. */
export interface LastRole {
  /** Null: for the whole organisation. */
  readonly venueId: string | null
  readonly holds: readonly Permission[]
}

/**
 * The live people with no role for the organisation or at any live venue (of `staffMemberId`, or all), each with the last
 * role they had; null when no trace of one is left (its venue was erased). A role at a deleted
 * venue counts as over since the venue was deleted.
 */
export async function peopleWithoutRole(
  tx: Pick<WriteTx, 'select'>,
  staffMemberId?: string,
): Promise<Map<string, LastRole | null>> {
  const rows = await tx
    .select({
      id: staffMembers.id,
      venueId: roleAssignments.venueId,
      endedAt: roleAssignments.endedAt,
      venueArchivedAt: venues.archivedAt,
      kind: roles.kind,
      permissions: roles.permissions,
    })
    .from(staffMembers)
    .leftJoin(roleAssignments, eq(roleAssignments.staffMemberId, staffMembers.id))
    .leftJoin(roles, eq(roles.id, roleAssignments.roleId))
    .leftJoin(venues, eq(venues.id, roleAssignments.venueId))
    .where(
      and(
        isNull(staffMembers.archivedAt),
        ...(staffMemberId === undefined ? [] : [eq(staffMembers.id, staffMemberId)]),
      ),
    )
  const people = new Map<string, { over: number; last: LastRole } | 'working' | null>()
  for (const row of rows) {
    const known = people.get(row.id) ?? null
    if (known === 'working') continue
    if (row.permissions === null) {
      people.set(row.id, known)
      continue
    }
    const over = row.endedAt ?? row.venueArchivedAt
    if (over === null) {
      people.set(row.id, 'working')
    } else if (known === null || over.getTime() > known.over) {
      const holds = oldPermissionsOfRoles([
        { kind: row.kind as ShippedRole | null, keys: row.permissions },
      ])
      people.set(row.id, { over: over.getTime(), last: { venueId: row.venueId, holds } })
    } else {
      people.set(row.id, known)
    }
  }
  return new Map(
    [...people].flatMap(([id, found]) =>
      found === 'working' ? [] : [[id, found === null ? null : found.last] as const],
    ),
  )
}

/** True for an owner or admin of the organisation, and for Restro's own team. */
export async function runsOrganisation(
  tx: Pick<WriteTx, 'select'>,
  tenantId: string,
  actor: ServiceActor,
  known?: ActorFacts,
): Promise<boolean> {
  if (actor.kind !== 'operator' && actor.kind !== 'user') return false
  const facts = await factsOf(tx, tenantId, actor, known)
  if (actor.kind === 'operator') return facts.team
  const { member, ended, roles: held } = facts
  return member && !ended && held.some(({ kind }) => kind === 'owner' || kind === 'admin')
}

/**
 * Whether the actor may remove a person who has no role left: `settings.roles` here always; then
 * whoever runs the organisation, at any venue, and at the venue of the person's last role somebody
 * who holds everything that role held. `staff_missing`: this venue is not where to ask.
 */
export function mayRemoveWithoutRole(
  last: LastRole | null,
  actor: {
    readonly venueId: string
    readonly permissions: ReadonlySet<string>
    readonly runsOrganisation: boolean
  },
): 'yes' | 'staff_missing' | 'permission_denied' {
  if (!actor.permissions.has('settings.roles')) return 'permission_denied'
  if (actor.runsOrganisation) return 'yes'
  if (last === null || last.venueId !== actor.venueId) return 'staff_missing'
  return last.holds.every((permission) => actor.permissions.has(permission))
    ? 'yes'
    : 'permission_denied'
}

/** What a person's sign-in is worth in one organisation. */
export interface SignInStanding {
  /** The membership has ended: the organisation is no longer the person's (`endedAccounts`). */
  readonly ended: boolean
  /**
   * The session was a shared device here and was stopped, or its person has left: the browser has
   * to sign in again. A stopped device never goes back to being the person's own sign-in.
   */
  readonly deviceStopped: boolean
}

/**
 * What the facts of a sign-in say it is worth in their organisation. An account that is no member
 * there has nothing: ended.
 */
export function signInStandingOf(facts: ActorFacts): SignInStanding {
  if (!facts.member) return { ended: true, deviceStopped: false }
  const { ended, tablet, tabletStopped } = facts
  return { ended, deviceStopped: tabletStopped || (ended && tablet !== null) }
}

/**
 * Reads what this sign-in is worth in the organisation the transaction is scoped to, in one
 * statement: the web app asks it on every request (`getAccess`), so a removal or a stop holds from
 * its commit on.
 */
export async function signInStanding(
  tx: Pick<WriteTx, 'select'>,
  input: { readonly tenantId: string; readonly userId: string; readonly sessionId: string },
): Promise<SignInStanding> {
  return signInStandingOf(await readFacts(tx, input.tenantId, input))
}
