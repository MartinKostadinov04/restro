// The data access layer for "who is this, and which tenant are they working in". Every admin page
// and server action calls `requireAccess()` itself: layouts do not re-run on client navigation,
// so a layout check is not a guard (Next.js "Authentication" guide), and the proxy only checks
// that a session cookie exists. The tenant is never taken from the URL or the request body: it is
// an organisation the signed-in person is a member of, read from the database.
import { LEFT_ROLE } from '@restro/core/service'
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
import { endSession, finishLeaving, isUnfinished, membershipsOf, placeOf } from './staff/leaving'

/** An organisation the person belongs to. `id` is the tenant id (`tn_…`). */
export interface Organization {
  readonly id: string
  readonly name: string
  readonly slug: string
  /** The person's role in it: `owner`, `admin` or `member` (Better Auth may join several with commas). */
  readonly role: string
}

/** A signed-in person and the organisation they are working in. */
export interface Access {
  readonly user: { readonly id: string; readonly name: string; readonly email: string }
  /**
   * The session's id (not its token): what the service write path names as the actor's sign-in
   * (`ServiceContext.actor.sessionId`), e.g. for a table code's reveal (#70).
   */
  readonly sessionId: string
  /**
   * When this session began, i.e. when the person last entered their password (#72): a settings
   * change asks for it again after 15 minutes (`FRESH_SIGN_IN_MINUTES`, D122 §7).
   */
  readonly signedInAt: Date
  readonly organizations: readonly Organization[]
  /** The organisation (tenant) every data query is scoped to; null if they belong to none. */
  readonly organization: Organization | null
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
 */
export const getAccess = cache(async (): Promise<Access | null> => {
  await assertAuthRoleIsSafe()
  const session = await getAuth().api.getSession({ headers: await headers() })
  if (!session) return null
  const memberships = await membershipsOf(session.user.id)
  const activeId = session.session.activeOrganizationId ?? null
  const device = isDeviceAccountEmail(session.user.email)
  let organizations: Organization[] = memberships
  let organization =
    memberships.find((membership) => membership.id === activeId) ?? memberships[0] ?? null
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
    // Back after leaving, with the mark still on: they are a member as before.
    organization =
      place.current?.role === LEFT_ROLE ? { ...place.current, role: 'member' } : place.current
    organizations = memberships.flatMap((row) =>
      row.id === organization?.id
        ? [organization]
        : row.role === LEFT_ROLE || place.ended.includes(row)
          ? []
          : [row],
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
  }
  return {
    user: { id: session.user.id, name: session.user.name, email: session.user.email },
    sessionId: session.session.id,
    signedInAt: new Date(session.session.createdAt),
    organizations,
    organization,
  }
})

/** Where to send someone who is not signed in. */
export const LOGIN_PATH = '/login'

/** The signed-in person, or a redirect to the sign-in page. */
export async function requireAccess(): Promise<Access> {
  const access = await getAccess()
  if (!access) redirect(LOGIN_PATH)
  return access
}

/** Like `requireAccess`, for pages that need a tenant: returns the organisation too. */
export async function requireTenant(): Promise<Access & { organization: Organization }> {
  const access = await requireAccess()
  if (!access.organization) redirect('/no-organization')
  return { ...access, organization: access.organization }
}
