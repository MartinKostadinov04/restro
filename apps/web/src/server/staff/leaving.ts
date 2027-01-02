// The sign-in side of leaving, of unlinking an account and of stopping a shared device (D141, #1252).
// Core's commands end everything of ours in one transaction (core/service/leaving.ts); what is left
// is Better Auth's: the membership row, which the app may not delete (D83) and so marks as left, and
// the sessions, which it deletes.
//
// Access ends first. From the command's commit the membership gives nothing and a stopped device's
// session is refused, both read on every request (`getAccess`). So a failure here leaves the person
// out, never in, and everything here may run again: the same change asked again finishes it, and
// so does the next request of the sign-in that was to end.
//
// Nobody is signed out of what they still have. An account with another organisation keeps its
// sessions; only a browser that was a shared device here is signed out, because
// a device never goes back to being a person's own sign-in. An account of Restro's team keeps its
// sessions too: they work where the team entered, and no membership moves or ends them (D211).
//
// `getAccess` runs on every request, so it reads what one membership is worth, not all of them: the
// active organisation's, and another's only when that one has ended (#1203).
import {
  type ActorFacts,
  endedAccounts,
  holdsOperatorGrant,
  LEFT_ROLE,
  signInStandingOf,
} from '@restro/core/service'
import {
  authMember,
  authOrganization,
  authPasskey,
  authSession,
  authUser,
  operators,
  sharedDevices,
  withTenant,
} from '@restro/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'
import { factsOfSignIn } from './facts'

/**
 * One membership of an account, as Better Auth's row says. Its `role` is only the mark of who has
 * left (`LEFT_ROLE`): what the account may do there comes from its roles (D212, `staff/facts.ts`).
 */
export interface Membership {
  /** The organisation's id, which is the tenant's. */
  readonly id: string
  readonly name: string
  readonly slug: string
  readonly role: string
}

/** What an account was given: memberships, and a place on Restro's team. */
export interface Account {
  /** The one it joined first at the front. */
  readonly memberships: Membership[]
  readonly email: string | null
  /** When its grant of Restro's team was given (`staff/team.ts` says whether it holds); null for none. */
  readonly teamSince: Date | null
  /**
   * The passkey this sign-in was made with (#1280): `live` or `ended`, and `none` for a sign-in
   * made another way, or when no sign-in was asked about. `keyHolds` says what it means.
   */
  readonly key: 'none' | 'live' | 'ended'
}

/**
 * Reads an account's memberships and grant, and the passkey of the sign-in that asks, in one
 * question, because every request asks them all.
 */
export async function accountOf(userId: string, sessionId = ''): Promise<Account> {
  const rows = await getAuthDb()
    .select({
      email: authUser.email,
      teamSince: operators.grantedAt,
      membership: {
        id: authOrganization.id,
        name: authOrganization.name,
        slug: authOrganization.slug,
      },
      role: authMember.role,
      passkeyId: authSession.passkeyId,
      keyOwner: authPasskey.userId,
      keyEnded: authPasskey.revokedAt,
    })
    .from(authUser)
    .leftJoin(operators, and(eq(operators.userId, authUser.id), isNull(operators.revokedAt)))
    .leftJoin(authMember, eq(authMember.userId, authUser.id))
    .leftJoin(authOrganization, eq(authOrganization.id, authMember.organizationId))
    .leftJoin(authSession, and(eq(authSession.id, sessionId), eq(authSession.userId, authUser.id)))
    .leftJoin(authPasskey, eq(authPasskey.id, authSession.passkeyId))
    .where(eq(authUser.id, userId))
    .orderBy(asc(authMember.createdAt))
  const [first] = rows
  const counts = first?.keyOwner === userId && first.keyEnded === null
  return {
    memberships: rows.flatMap(({ membership, role }) =>
      membership === null || role === null ? [] : [{ ...membership, role }],
    ),
    email: first?.email ?? null,
    teamSince: first?.teamSince ?? null,
    key: (first?.passkeyId ?? null) === null ? 'none' : counts ? 'live' : 'ended',
  }
}

/** The account's memberships, the one it joined first at the front. */
export async function membershipsOf(userId: string): Promise<Membership[]> {
  return (await accountOf(userId)).memberships
}

/** Where a sign-in stands, read from the memberships it was given. */
export interface SignInPlace {
  /** The first organisation the account still has: the active one if it can be; null for none. */
  readonly current: Membership | null
  /** What was read of the person there, for the rest of the request to use; null with `current`. */
  readonly facts: ActorFacts | null
  /** The browser was a shared device and was stopped: it has to sign in again. */
  readonly deviceStopped: boolean
  /** The organisations found ended on the way. */
  readonly ended: readonly Membership[]
}

/**
 * Finds the organisation a sign-in works in: the active one, else the first one joined that the
 * person hasn't left, asking each in turn and stopping at the first that holds. The ones marked as
 * left come last: they hold only for somebody who came back and whose mark is still on.
 */
export async function placeOf(
  memberships: readonly Membership[],
  signIn: {
    readonly userId: string
    readonly sessionId: string
    readonly activeId: string | null
  },
): Promise<SignInPlace> {
  const rank = (row: Membership) =>
    row.id === signIn.activeId ? 0 : row.role === LEFT_ROLE ? 2 : 1
  const ended: Membership[] = []
  for (const row of [...memberships].sort((a, b) => rank(a) - rank(b))) {
    const { userId, sessionId } = signIn
    const facts = await factsOfSignIn({ tenantId: row.id, userId, sessionId })
    const standing = signInStandingOf(facts)
    if (standing.deviceStopped) return { current: null, facts: null, deviceStopped: true, ended }
    if (!standing.ended) return { current: row, facts, deviceStopped: false, ended }
    ended.push(row)
  }
  return { current: null, facts: null, deviceStopped: false, ended }
}

/**
 * The organisation a new sign-in starts in: the first one joined that the person hasn't left. None
 * for Restro's team, which works in an organisation only after entering it (D211).
 */
export async function firstOrganizationOf(userId: string): Promise<string | null> {
  if (await holdsOperatorGrant(getAuthDb(), userId)) return null
  const place = await placeOf(await membershipsOf(userId), {
    userId,
    sessionId: '',
    activeId: null,
  })
  return place.current?.id ?? null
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

/** Puts `to` in place of `from` as the membership's role; one changed meanwhile stands. */
async function changeMark(
  tenantId: string,
  userId: string,
  from: string,
  to: string,
): Promise<void> {
  await getAuthDb()
    .update(authMember)
    .set({ role: to })
    .where(
      and(
        eq(authMember.organizationId, tenantId),
        eq(authMember.userId, userId),
        eq(authMember.role, from),
      ),
    )
}

/**
 * Finishes a leaving that core has committed: deletes the account's sessions when no organisation
 * is left to it, or else moves them to one it still has, and marks the membership as left. Does
 * nothing to an account whose membership here has not ended.
 */
export async function finishLeaving(input: {
  readonly tenantId: string
  readonly userId: string
}): Promise<void> {
  const { tenantId, userId } = input
  // First: a stopped browser's session must be gone before the account's are moved elsewhere.
  await signOutStoppedDevices(tenantId)
  const memberships = await membershipsOf(userId)
  const here = memberships.find((membership) => membership.id === tenantId)
  if (here === undefined) return
  // Asked about this organisation first, so `ended` says whether it has ended.
  const place = await placeOf(memberships, { userId, sessionId: '', activeId: tenantId })
  if (!place.ended.includes(here)) return
  const db = getAuthDb()
  const team = await holdsOperatorGrant(db, userId)
  if (!team && place.current === null) {
    await db.delete(authSession).where(eq(authSession.userId, userId))
  } else if (!team && place.current !== null) {
    await db
      .update(authSession)
      .set({ activeOrganizationId: place.current.id })
      .where(and(eq(authSession.userId, userId), eq(authSession.activeOrganizationId, tenantId)))
  }
  // Last, so an unmarked row still says that the sessions are to be ended (`isUnfinished`).
  if (here.role !== LEFT_ROLE) await changeMark(tenantId, userId, here.role, LEFT_ROLE)
}

/**
 * True when an ended membership's sessions are still to be ended: it isn't marked yet, or a session
 * still works in it. The second catches somebody who came back and left again while the first
 * leaving's mark was still on.
 */
export function isUnfinished(membership: { readonly role: string }, worksThere: boolean): boolean {
  return membership.role !== LEFT_ROLE || worksThere
}

/**
 * Brings Better Auth's rows in line with who has left the organisation and who is back, after a
 * removal, an unlinked account or a linked one. It reads what is still owed rather than being told,
 * so the same change asked again finishes one that failed halfway, whoever's it was.
 */
export async function settleMemberships(tenantId: string): Promise<void> {
  await signOutStoppedDevices(tenantId)
  const db = getAuthDb()
  const [ended, members, working] = await Promise.all([
    withTenant(getPool(), tenantId, (tx) => endedAccounts(tx, tenantId)),
    db
      .select({ userId: authMember.userId, role: authMember.role })
      .from(authMember)
      .where(eq(authMember.organizationId, tenantId)),
    db
      .selectDistinct({ userId: authSession.userId })
      .from(authSession)
      .where(eq(authSession.activeOrganizationId, tenantId)),
  ])
  const signedIn = new Set(working.map((row) => row.userId))
  for (const { userId, role } of members) {
    if (!ended.has(userId)) {
      // Back: the mark is spent, and the next leaving starts from an unmarked row.
      if (role === LEFT_ROLE) await changeMark(tenantId, userId, LEFT_ROLE, 'member')
    } else if (isUnfinished({ role }, signedIn.has(userId))) {
      await finishLeaving({ tenantId, userId })
    }
  }
}
