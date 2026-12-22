// The sign-in side of leaving and of stopping a shared device (D141, #1252). Core's commands end
// everything of ours in one transaction (core/service/leaving.ts); what is left is Better Auth's:
// the membership row, which the app may not delete (D83) and so marks as left, and the sessions,
// which it deletes.
//
// Access ends first. From the command's commit the membership gives nothing and a stopped device's
// session is refused, both read on every request (`getAccess`). So a failure here leaves the person
// out, never in, and everything here may run again: the same removal asked again finishes it, and
// so does the next request of the sign-in that was to end.
//
// Nobody is signed out of what they still have. An account with another organisation, or an
// owner's, keeps its sessions; only a browser that was a shared device here is signed out, because
// a device never goes back to being a person's own sign-in.
import { endedAccounts, LEFT_ROLE, type SignInStanding, signInStanding } from '@restro/core/service'
import { authMember, authOrganization, authSession, sharedDevices, withTenant } from '@restro/db'
import { and, asc, eq, inArray } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'

/** One membership of an account, as Better Auth's row says, and whether it has ended. */
export interface Membership {
  /** The organisation's id, which is the tenant's. */
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly role: string
  readonly ended: boolean
}

type MembershipRow = Omit<Membership, 'ended'>

/** The account's memberships, the one it joined first at the front. */
async function membershipRows(userId: string): Promise<MembershipRow[]> {
  return getAuthDb()
    .select({
      id: authOrganization.id,
      name: authOrganization.name,
      slug: authOrganization.slug,
      role: authMember.role,
    })
    .from(authMember)
    .innerJoin(authOrganization, eq(authOrganization.id, authMember.organizationId))
    .where(eq(authMember.userId, userId))
    .orderBy(asc(authMember.createdAt))
}

/** The account's memberships, each with whether the person has left (`endedAccounts`). */
export async function membershipsOf(userId: string): Promise<Membership[]> {
  return Promise.all(
    (await membershipRows(userId)).map(async (row) => ({
      ...row,
      ended: await withTenant(
        getPool(),
        row.id,
        async (tx) => (await endedAccounts(tx, [{ userId, role: row.role }])).size > 0,
      ),
    })),
  )
}

/** The memberships as one sign-in has them: ended or not, and whether it is a stopped device. */
export async function standingsOf(input: {
  readonly userId: string
  readonly sessionId: string
}): Promise<(MembershipRow & SignInStanding)[]> {
  return Promise.all(
    (await membershipRows(input.userId)).map(async (row) => ({
      ...row,
      ...(await withTenant(getPool(), row.id, (tx) =>
        signInStanding(tx, { ...input, role: row.role }),
      )),
    })),
  )
}

/** Ends one sign-in: its session row is deleted, so that browser has to sign in again. */
export async function endSession(sessionId: string): Promise<void> {
  await getAuthDb().delete(authSession).where(eq(authSession.id, sessionId))
}

/**
 * Signs out every browser that was a shared device of the organisation and was stopped. Safe to
 * run again: a session deleted already is no row.
 */
export async function signOutStoppedDevices(tenantId: string): Promise<void> {
  const devices = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({ sessionId: sharedDevices.sessionId, revokedAt: sharedDevices.revokedAt })
      .from(sharedDevices),
  )
  const live = new Set(devices.flatMap((d) => (d.revokedAt === null ? [d.sessionId] : [])))
  const stopped = devices.flatMap((d) => (live.has(d.sessionId) ? [] : [d.sessionId]))
  if (stopped.length === 0) return
  await getAuthDb().delete(authSession).where(inArray(authSession.id, stopped))
}

/**
 * Finishes a leaving that core has committed: marks the membership as left, and deletes the
 * account's sessions when no organisation is left to it; otherwise the sessions stay and move to
 * one it still has. Does nothing to an account whose membership here has not ended.
 */
export async function finishLeaving(input: {
  readonly tenantId: string
  readonly userId: string
}): Promise<void> {
  const { tenantId, userId } = input
  await signOutStoppedDevices(tenantId)
  const memberships = await membershipsOf(userId)
  const here = memberships.find((membership) => membership.id === tenantId)
  if (here?.ended !== true) return
  const db = getAuthDb()
  const remaining = memberships.find((membership) => !membership.ended)
  if (remaining === undefined) {
    await db.delete(authSession).where(eq(authSession.userId, userId))
  } else {
    await db
      .update(authSession)
      .set({ activeOrganizationId: remaining.id })
      .where(and(eq(authSession.userId, userId), eq(authSession.activeOrganizationId, tenantId)))
  }
  // Last, so an unmarked row still says that the sessions are to be ended (`getAccess`). Only the
  // role just read is replaced: one changed meanwhile, by an operator, stands.
  if (here.role !== LEFT_ROLE) {
    await db
      .update(authMember)
      .set({ role: LEFT_ROLE })
      .where(
        and(
          eq(authMember.organizationId, tenantId),
          eq(authMember.userId, userId),
          eq(authMember.role, here.role),
        ),
      )
  }
}
