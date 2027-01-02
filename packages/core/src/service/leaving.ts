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
  authPasskey,
  authSession,
  authUser,
  pushSubscriptions,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  venues,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import type { VenueKey } from '../access'
import { newId } from '../ids'
import { isPhoneAccountEmail } from '../phone-account'
import type { Standing } from './access'
import type { ActorFacts } from './access/facts'
import type { ServiceTx } from './definition'
import { endedAccounts } from './grants'
import { ROLE_COLUMNS } from './roles-held'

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

/**
 * Whether somebody can sign in to the organisation at all: an account whose membership has not ended
 * and, for the account made for their phones, a phone that still signs them in.
 */
export async function canSignIn(stx: ServiceTx, staffMemberId: string): Promise<boolean> {
  const account = await accountOfStaff(stx, staffMemberId)
  if (account === null || (await membershipIsEnded(stx, account))) return false
  const rows = await stx.tx
    .select({ email: authUser.email, passkeyId: authPasskey.id })
    .from(authUser)
    .leftJoin(authPasskey, and(eq(authPasskey.userId, authUser.id), isNull(authPasskey.revokedAt)))
    .where(eq(authUser.id, account.userId))
  return rows.some(({ email, passkeyId }) => passkeyId !== null || !isPhoneAccountEmail(email))
}

/**
 * The live shared devices signed in with one of the account's own sessions: at these venues, or
 * anywhere in the organisation. A tablet paired with a code has an account of its own
 * and is never among them.
 */
export async function markedDevicesOf(
  stx: ServiceTx,
  userId: string,
  venueIds?: readonly string[],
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
        ...(venueIds === undefined ? [] : [inArray(sharedDevices.venueId, [...venueIds])]),
      ),
    )
  return rows.map((row) => row.id)
}

/**
 * Ends the account's installed devices for alerts in this organisation, but for the one of `keep`
 * (an endpoint's hash); how many there were.
 */
export async function endPhonesOf(
  stx: Pick<ServiceTx, 'tx' | 'provenance'>,
  userId: string,
  keep: string | null = null,
): Promise<number> {
  const ended = await stx.tx
    .update(pushSubscriptions)
    .set({ revokedAt: sql`now()`, ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        isNull(pushSubscriptions.revokedAt),
        keep === null ? undefined : ne(pushSubscriptions.endpointHash, keep),
      ),
    )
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
  /** What that role held, as permissions of the new list. */
  readonly keys: readonly string[]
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
      permissions: ROLE_COLUMNS.permissions,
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
      const last = { venueId: row.venueId, keys: row.permissions }
      people.set(row.id, { over: over.getTime(), last })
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

/** Whether they hold `people.remove` for the whole organisation, not only at each venue. */
export const removesEverywhere = (standing: Standing): boolean =>
  holdsEverywhere(standing, 'people.remove')

/** Whether they hold a permission for the whole organisation, not only at each venue. */
export const holdsEverywhere = (standing: Standing, key: VenueKey): boolean =>
  standing.holdsAllOf([{ venueId: null, keys: [key] }])

/**
 * Whether the actor may remove a person who has no role left: `people.remove` here always; then
 * whoever holds it for the whole organisation, at any venue, and at the venue of the person's last
 * role somebody who holds everything that role held. `staff_missing`: this venue is not where to ask.
 * Ending such a person's phone asks the same of `people.phone` (#1280).
 */
export function mayRemoveWithoutRole(
  last: LastRole | null,
  actor: {
    readonly venueId: string
    /** Whether they hold the permission here. */
    readonly may: boolean
    /** Whether what they hold here covers these permissions. */
    readonly holdsAll: (keys: readonly string[]) => boolean
    /** Whether they hold it for the whole organisation (`holdsEverywhere`). */
    readonly everywhere: boolean
  },
): 'yes' | 'staff_missing' | 'permission_denied' {
  if (!actor.may) return 'permission_denied'
  if (actor.everywhere) return 'yes'
  if (last === null || last.venueId !== actor.venueId) return 'staff_missing'
  return actor.holdsAll(last.keys) ? 'yes' : 'permission_denied'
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
 * there has nothing: ended. The web app asks on every request (`getAccess`), so a removal or a stop
 * holds from its commit on.
 */
export function signInStandingOf(facts: ActorFacts): SignInStanding {
  if (!facts.member) return { ended: true, deviceStopped: false }
  const { ended, tablet, tabletStopped } = facts
  return { ended, deviceStopped: tabletStopped || (ended && tablet !== null) }
}
