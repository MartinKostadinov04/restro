// Who is signed in on the browser a Better Auth endpoint of ours was called from: people's own phones
// and a tablet's pairing both ask before somebody else's sign-in takes that one's place.
import { isDeviceAccountEmail } from '@restro/core/service'
import { getSessionFromCtx } from 'better-auth/api'

import type { AlertsOwner } from './alerts-here'
import { deviceKeyOf, isPairedTablet } from './device-pairing'
import { accountOf } from './leaving'
import { keyHolds } from './own-phones'
import { everSharedDevice } from './team'

export type Ctx = Parameters<typeof getSessionFromCtx>[0]

export interface SignedInHere extends AlertsOwner {
  readonly email: string
  readonly name: string
  readonly signedInAt: Date
  readonly sessionId: string
  readonly token: string
  readonly tablet: boolean
  /** An account of Restro's team. */
  readonly team: boolean
}

/** Whether this browser is a paired shared tablet, whoever is signed in on it (`isPairedTablet`). */
export const onPairedTablet = (ctx: Ctx): Promise<boolean> =>
  isPairedTablet(
    deviceKeyOf(
      (name) => ctx.getCookie(name) ?? undefined,
      ctx.context.authCookies.sessionToken.attributes.secure === true,
    ),
  )

/** Who is signed in on this browser, if their sign-in still counts, and whether it is a tablet's. */
export async function signedInHere(ctx: Ctx): Promise<SignedInHere | null> {
  const found = await getSessionFromCtx(ctx)
  if (!found) return null
  const { user, session } = found
  const account = await accountOf(user.id, session.id)
  if (!keyHolds(account)) return null
  // The one it works in too: Restro's team is in an organisation it is no member of.
  const { activeOrganizationId: active } = session as { activeOrganizationId?: string | null }
  const organizations = new Set(account.memberships.map(({ id }) => id))
  if (active) organizations.add(active)
  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    signedInAt: new Date(session.createdAt),
    sessionId: session.id,
    token: session.token,
    organizations: [...organizations],
    team: account.teamSince !== null,
    tablet:
      isDeviceAccountEmail(user.email) || (await everSharedDevice([...organizations], session.id)),
  }
}
