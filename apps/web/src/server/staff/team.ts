// The sign-in of Restro's team (D211, #1226), answered in one place: whose it is, how long it
// lasts, and the way into an organisation and out of it.
//
// The team is in no organisation by membership. A member of it enters one: the organisation's Log
// says so first, and only then does their session work there. What the session may do is read again
// on every request, so ending the grant ends the access at the next one. A sign-in lasts 12 hours,
// and one that began before the grant doesn't count, so nobody is on the team by a sign-in that
// started as something else: whoever restores an ended grant has to set `granted_at` anew.
//
// A shared device is never the team's sign-in, whoever paired it, live or stopped, and neither is
// a paired tablet's own account, whatever row exists for it (D122 §7).
import { newId } from '@restro/core'
import { isDeviceAccountEmail, recordTeamEntry } from '@restro/core/service'
import { authOrganization, authSession, sharedDevices, withTenant } from '@restro/db'
import { and, asc, eq } from 'drizzle-orm'
import { cache } from 'react'

import { getAuthDb, getPool } from '../db'
import { type Account, accountOf } from './leaving'

/** How long a sign-in of the team lasts; then the password again. */
export const TEAM_SIGN_IN_HOURS = 12

/** One sign-in of an account. */
export interface AccountSignIn {
  readonly userId: string
  readonly sessionId: string
}

/** What the team's sign-in is read from. */
type TeamAccount = Pick<Account, 'memberships' | 'email' | 'teamSince'>

/** Whether the browser is, or was, a shared device of one of these organisations. */
export async function everSharedDevice(
  organizationIds: readonly string[],
  sessionId: string,
): Promise<boolean> {
  for (const id of organizationIds) {
    const rows = await withTenant(getPool(), id, (tx) =>
      tx
        .select({ id: sharedDevices.id })
        .from(sharedDevices)
        .where(eq(sharedDevices.sessionId, sessionId))
        .limit(1),
    )
    if (rows.length > 0) return true
  }
  return false
}

const organizationsOf = ({ memberships }: TeamAccount) => memberships.map(({ id }) => id)

/** When the account's live grant was given, if this sign-in may use it; null for everybody else. */
async function grantFor(account: TeamAccount, sessionId: string): Promise<Date | null> {
  if (account.teamSince === null) return null
  if (account.email === null || isDeviceAccountEmail(account.email)) return null
  return (await everSharedDevice(organizationsOf(account), sessionId)) ? null : account.teamSince
}

/**
 * Whether the sign-in acts as Restro's team. Read once per request. How old the sign-in is, is
 * `teamSignInOf`'s to say: `getAccess` ends one that is over before anything asks this.
 */
export const isTeamSignIn = cache(
  async (userId: string, sessionId: string): Promise<boolean> =>
    (await grantFor(await accountOf(userId), sessionId)) !== null,
)

/** `none`: not the team's sign-in. `over`: the team's, but it has to be made again. */
export async function teamSignInOf(
  account: TeamAccount,
  signIn: { readonly sessionId: string; readonly signedInAt: Date },
  now: Date = new Date(),
): Promise<'none' | 'over' | 'live'> {
  const grantedAt = await grantFor(account, signIn.sessionId)
  if (grantedAt === null) return 'none'
  const began = signIn.signedInAt.getTime()
  const ends = began + TEAM_SIGN_IN_HOURS * 3_600_000
  return began < grantedAt.getTime() || now.getTime() >= ends ? 'over' : 'live'
}

/** Every organisation, by name: what the team chooses from. For the team's own page only. */
export async function everyOrganization(): Promise<
  { readonly id: string; readonly name: string }[]
> {
  return getAuthDb()
    .select({ id: authOrganization.id, name: authOrganization.name })
    .from(authOrganization)
    .orderBy(asc(authOrganization.name), asc(authOrganization.id))
}

/** The organisation a team's sign-in is in, or null for one that is not there. */
export async function organizationById(
  id: string,
): Promise<{ readonly id: string; readonly name: string; readonly slug: string } | null> {
  const [row] = await getAuthDb()
    .select({ id: authOrganization.id, name: authOrganization.name, slug: authOrganization.slug })
    .from(authOrganization)
    .where(eq(authOrganization.id, id))
    .limit(1)
  return row ?? null
}

/** Sets where the sign-in works; false when the sign-in is gone. */
async function workIn(signIn: AccountSignIn, organizationId: string | null): Promise<boolean> {
  const moved = await getAuthDb()
    .update(authSession)
    .set({ activeOrganizationId: organizationId })
    .where(and(eq(authSession.id, signIn.sessionId), eq(authSession.userId, signIn.userId)))
    .returning({ id: authSession.id })
  return moved.length === 1
}

/**
 * Lets a live sign-in of the team into an organisation. The Log's line comes first, in its own
 * transaction, which checks the grant and the device again: without it nobody is let in. Should
 * the second step fail, the Log names an entry that did not happen, never the other way round.
 */
export async function enterAsTeam(signIn: AccountSignIn, organizationId: string): Promise<boolean> {
  if ((await organizationById(organizationId)) === null) return false
  const recorded = await recordTeamEntry(getPool(), {
    tenantId: organizationId,
    userId: signIn.userId,
    sessionId: signIn.sessionId,
    jobId: newId('jb'),
  })
  return recorded && (await workIn(signIn, organizationId))
}

/** Takes the sign-in out of the organisation it is in. */
export async function leaveAsTeam(signIn: AccountSignIn): Promise<boolean> {
  return workIn(signIn, null)
}
