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
  sharedDevices,
  staffMembers,
  venues,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'

import type { ServiceTx } from './definition'
import { endedAccounts, holdsEverything } from './grants'

/** The account a staff member signs in with, and what it is in the organisation. */
export interface StaffAccount {
  readonly userId: string
  /** `auth_member.role`; null when the account is no member of the organisation. */
  readonly role: string | null
  /** False for an owner or admin: what the account has here isn't the staff member's to end. */
  readonly endable: boolean
}

/** The staff member's own account, or null when they have none (a PIN only). */
export async function accountOfStaff(
  stx: ServiceTx,
  staffMemberId: string,
): Promise<StaffAccount | null> {
  const [row] = await stx.tx
    .select({ userId: staffMembers.userId, role: authMember.role })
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
  return { userId: row.userId, role: row.role, endable: !holdsEverything(row.role ?? '') }
}

/** True when the account's membership has ended, read in this command's own transaction. */
export async function membershipIsEnded(stx: ServiceTx, account: StaffAccount): Promise<boolean> {
  if (account.role === null) return true
  const ended = await endedAccounts(stx.tx, [{ userId: account.userId, role: account.role }])
  return ended.has(account.userId)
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
 * Reads what this sign-in is worth in the organisation the transaction is scoped to. The web app
 * asks it on every request (`getAccess`), so a removal or a stop holds from its commit on.
 */
export async function signInStanding(
  tx: Pick<WriteTx, 'select'>,
  input: { readonly userId: string; readonly sessionId: string; readonly role: string },
): Promise<SignInStanding> {
  const ended = (await endedAccounts(tx, [input])).has(input.userId)
  const devices = await tx
    .select({ revokedAt: sharedDevices.revokedAt })
    .from(sharedDevices)
    .where(eq(sharedDevices.sessionId, input.sessionId))
  const live = devices.some((device) => device.revokedAt === null)
  return { ended, deviceStopped: devices.length > 0 && (ended || !live) }
}
