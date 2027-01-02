// The data access layer for "who is this, and which tenant are they working in". Every admin page
// and server action calls `requireAccess()` itself: layouts do not re-run on client navigation,
// so a layout check is not a guard (Next.js "Authentication" guide), and the proxy only checks
// that a session cookie exists. The tenant is never taken from the URL or the request body: it is
// an organisation the signed-in person is a member of, read from the database, or for Restro's team
// the one they entered (D211).
import { type ActorFacts, LEFT_ROLE, organizationRoleIn } from '@restro/core/service'
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { cache } from 'react'

import { getAuth } from './auth'
import { assertAuthRoleIsSafe } from './db'
import {
  deviceAccountHolds,
  deviceKeyOf,
  isDeviceAccountEmail,
  signOutDeviceAccount,
} from './staff/device-pairing'
import { factsOfSignIn } from './staff/facts'
import { accountOf, endSession, finishLeaving, isUnfinished, placeOf } from './staff/leaving'
import { keyHolds } from './staff/own-phones'
import { organizationById, teamSignInOf } from './staff/team'

/** An organisation the person belongs to, or as Restro's team is in. `id` is the tenant id (`tn_…`). */
export interface Organization {
  readonly id: string
  readonly name: string
  readonly slug: string
  /**
   * The person's role in it, `owner`, `admin` or `member`, from the role they hold for the whole
   * organisation (D212). Restro's team holds everything, in every organisation (D211): `owner`.
   * Read only for the organisation they work in; the others of the list say `member`.
   */
  readonly role: string
}

/** A signed-in person and the organisation they are working in. */
export interface SignedIn {
  readonly user: {
    readonly id: string
    readonly name: string
    /** What the password is asked for with. It may be made up: a screen shows `shownEmail`. */
    readonly email: string
  }
  /**
   * The session's id (not its token): what the service write path names as the actor's sign-in
   * (`ServiceContext.actor.sessionId`), e.g. for a table code's reveal (#70).
   */
  readonly sessionId: string
  /**
   * When this session began, i.e. when the person last entered their password or used their
   * passkey (#72, #1280): a settings change asks for it again after 15 minutes
   * (`FRESH_SIGN_IN_MINUTES`, D122 §7).
   */
  readonly signedInAt: Date
  readonly organizations: readonly Organization[]
  /**
   * The organisation (tenant) every data query is scoped to; null if they belong to none, or are
   * Restro's team and have entered none.
   */
  readonly organization: Organization | null
  /** A sign-in of Restro's team (D211): in an organisation because it entered it, not as a member. */
  readonly restroTeam: boolean
  /**
   * What was read of the person in `organization`, once for the whole request: every check of this
   * request answers from it, and a write asks again in its own transaction. Never sent to a browser.
   */
  readonly facts?: ActorFacts
}

/**
 * The signed-in person, or null. The active organisation is the one the session names if the
 * person is still a member of it, else the first one they joined.
 *
 * A paired tablet's own account (#311) gets in only while its device is live and the tablet sends
 * the device key whose hash the device holds; a removed device, a missing row or a wrong key signs
 * the account out here, at its next request, and it never holds a member's access meanwhile.
 *
 * A person who left an organisation (#1252) no longer has it here, from the moment the leaving
 * committed; when signing them out failed then, it is done now. A browser that was a shared device
 * and was stopped is signed out and refused, whosever account is on it. Only the organisation they
 * work in is asked about (`placeOf`), so `organizations` may still name another one they have left:
 * it is a list to switch between and gives nothing, because switching to it asks then.
 *
 * A sign-in made with a passkey (#1280) lasts only as long as the passkey: once a phone is ended, every
 * sign-in made with it is refused here at its next request.
 *
 * Restro's team (D211) is in the organisation its session entered (`enterOrganization`) and in no
 * other, a membership of their own included. Their grant is read here on every request, and a
 * sign-in older than 12 hours, or than the grant, is ended.
 */
export const getAccess = cache(async (): Promise<SignedIn | null> => {
  await assertAuthRoleIsSafe()
  const session = await getAuth().api.getSession({ headers: await headers() })
  if (!session) return null
  const activeId = session.session.activeOrganizationId ?? null
  const device = isDeviceAccountEmail(session.user.email)
  const signedIn = {
    user: { id: session.user.id, name: session.user.name, email: session.user.email },
    sessionId: session.session.id,
    signedInAt: new Date(session.session.createdAt),
  }
  const account = await accountOf(session.user.id, session.session.id)
  if (!keyHolds(account)) {
    await endSession(session.session.id)
    return null
  }
  const team = await teamSignInOf(account, signedIn)
  if (team === 'over') {
    await endSession(session.session.id)
    return null
  }
  if (team === 'live') {
    const entered = activeId === null ? null : await organizationById(activeId)
    const organization = entered === null ? null : { ...entered, role: 'owner' }
    const organizations = organization === null ? [] : [organization]
    if (organization === null) return { ...signedIn, organizations, organization, restroTeam: true }
    const facts = await factsOfSignIn({
      tenantId: organization.id,
      userId: signedIn.user.id,
      sessionId: signedIn.sessionId,
    })
    return { ...signedIn, organizations, organization, restroTeam: true, facts }
  }
  const { memberships } = account
  let organizations: Organization[] = memberships
  let organization: Organization | null =
    memberships.find((membership) => membership.id === activeId) ?? memberships[0] ?? null
  let facts: ActorFacts | null = null
  if (!device) {
    const place = await placeOf(memberships, {
      userId: session.user.id,
      sessionId: session.session.id,
      activeId,
    })
    if (place.deviceStopped) {
      await endSession(session.session.id)
      return null
    }
    const unfinished = place.ended.filter((row) => isUnfinished(row, row.id === activeId))
    for (const { id } of unfinished) {
      await finishLeaving({ tenantId: id, userId: session.user.id })
    }
    // Their sessions are gone, this one with them.
    if (unfinished.length > 0 && place.current === null) return null
    facts = place.facts
    const current: Organization | null =
      place.current === null || facts === null
        ? null
        : { ...place.current, role: organizationRoleIn(facts) }
    organization = current
    organizations = memberships.flatMap((row) =>
      row.id === current?.id
        ? [current]
        : row.role === LEFT_ROLE || place.ended.includes(row)
          ? []
          : [{ ...row, role: 'member' }],
    )
  }
  if (device) {
    // The key's cookie is `__Host-` wherever Better Auth's cookies are secure (#311).
    const secure = (await getAuth().$context).authCookies.sessionToken.attributes.secure === true
    const jar = await cookies()
    const holds = await deviceAccountHolds({
      tenantId: organization?.id ?? null,
      userId: session.user.id,
      sessionId: session.session.id,
      deviceKey: deviceKeyOf((name) => jar.get(name)?.value, secure),
    })
    if (!holds) {
      await signOutDeviceAccount(session.user.id)
      return null
    }
    // A paired tablet's account is no person: it has no role in the organisation, only the tablet's.
    if (organization !== null) {
      organization = { ...organization, role: 'member' }
      organizations = [organization]
      facts = await factsOfSignIn({
        tenantId: organization.id,
        userId: session.user.id,
        sessionId: session.session.id,
      })
    }
  }
  return {
    ...signedIn,
    organizations,
    organization,
    restroTeam: false,
    ...(facts === null ? {} : { facts }),
  }
})

/** Where to send someone who is not signed in. */
export const LOGIN_PATH = '/login'

/** Where Restro's team chooses the organisation to enter. */
export const TEAM_PATH = '/organizations'

/** The signed-in person, or a redirect to the sign-in page. */
export async function requireAccess(): Promise<SignedIn> {
  const access = await getAccess()
  if (!access) redirect(LOGIN_PATH)
  return access
}

/** Like `requireAccess`, for pages that need a tenant: returns the organisation too. */
export async function requireTenant(): Promise<SignedIn & { organization: Organization }> {
  const access = await requireAccess()
  if (!access.organization) redirect(access.restroTeam ? TEAM_PATH : '/no-organization')
  return { ...access, organization: access.organization }
}
