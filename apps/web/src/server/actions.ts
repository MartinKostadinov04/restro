'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'

import { action } from './action'
import { getAuth } from './auth'
import { requireAccess } from './session'
import { onSharedDevice } from './staff/shared-device'
import { enterAsTeam, leaveAsTeam } from './staff/team'

/**
 * Makes `organizationId` the session's active organisation (tenant). Only an organisation the
 * signed-in person is a member of is accepted (checked against the database, not the request),
 * and Better Auth's own `setActiveOrganization` checks the membership once more. Better Auth's
 * `/organization/set-active` is closed over HTTP (auth.ts), so the actions below are the only ways
 * in. Restro's team never switches: it enters, and the organisation's Log says so.
 */
async function setActiveOrganization(organizationId: unknown): Promise<boolean> {
  const access = await requireAccess()
  if (typeof organizationId !== 'string' || access.restroTeam) return false
  if (!access.organizations.some((organization) => organization.id === organizationId)) {
    return false
  }
  // A shared device stays the device of its own organisation's venue (D122 §7): switching would
  // leave it a full sign-in of the account in another organisation (lane 6 step 0, S1).
  if (
    access.organization !== null &&
    (await onSharedDevice({ tenantId: access.organization.id, sessionId: access.sessionId }))
  ) {
    return false
  }
  await getAuth().api.setActiveOrganization({
    headers: await headers(),
    body: { organizationId },
  })
  return true
}

/** Switches the organisation the signed-in person works in, and opens its venues. */
export const switchOrganization = action(
  { public: 'It asks who belongs to the other organisation, where no permission is held yet.' },
  async (organizationId: string): Promise<void> => {
    if (!(await setActiveOrganization(organizationId))) return
    revalidatePath('/', 'layout')
    redirect('/venues')
  },
)

/**
 * Puts a fresh sign-in back in the organisation the person was working in. A new session starts in
 * their first organisation (auth.ts), so the password prompt calls this before it retries a change
 * (C1); without it the change could land in another organisation. Restro's team enters it again, as
 * any new sign-in of theirs does.
 */
export const returnToOrganization = action(
  { public: 'It asks who belongs to the other organisation, where no permission is held yet.' },
  async (organizationId: string): Promise<{ ok: boolean }> => {
    const { restroTeam } = await requireAccess()
    return {
      ok: await (restroTeam ? enter(organizationId) : setActiveOrganization(organizationId)),
    }
  },
)

/** Puts a sign-in of Restro's team in the organisation; false for everybody else. */
async function enter(organizationId: unknown): Promise<boolean> {
  const access = await requireAccess()
  if (!access.restroTeam || typeof organizationId !== 'string') return false
  // Already in it: nothing happens, so the Log says nothing.
  if (access.organization?.id === organizationId) return true
  return enterAsTeam({ userId: access.user.id, sessionId: access.sessionId }, organizationId)
}

/**
 * Enters an organisation as Restro's team (D211), one the account need not belong to. Its Log says
 * so before the first page of it opens.
 */
export const enterOrganization = action(
  { public: 'It asks for Restro’s team itself, before they are in any organisation.' },
  async (organizationId: string): Promise<{ ok: boolean }> => {
    const ok = await enter(organizationId)
    if (ok) revalidatePath('/', 'layout')
    return { ok }
  },
)

/** Leaves the organisation Restro's team is in; nobody else is in one that way. */
export const leaveOrganization = action(
  { public: 'It asks for Restro’s team itself, and only ends what they entered.' },
  async (): Promise<{ ok: boolean }> => {
    const access = await requireAccess()
    if (!access.restroTeam) return { ok: false }
    const ok = await leaveAsTeam({ userId: access.user.id, sessionId: access.sessionId })
    if (ok) revalidatePath('/', 'layout')
    return { ok }
  },
)
