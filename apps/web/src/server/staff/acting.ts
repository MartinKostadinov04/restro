// Who acts when a signed-in account does something, answered in one place (D211, #1226): Restro's
// team as `operator`, everybody else as `user`, both with the sign-in they came through. Every
// read and write of the web app that names the account asks here, so that what the team may do and
// how its changes are recorded cannot differ from screen to screen. The person a PIN names on a
// shared device is not an account: `personAtSharedDevice` and `identifyAtSharedDevice` name them.
//
// Restro's team is an account with an unrevoked `operators` row, read as the app role, which may
// only SELECT that table. A shared device is never the team's own sign-in, whosever account it
// was paired with (D122 §7): what is done there stays the account's. The answer opens nothing by
// itself: the service path and the worker read the grant, the session and the device again.
import type { ServiceActor } from '@restro/core/service'
import { operators } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { cache } from 'react'

import { getAuthDb } from '../db'
import { onSharedDevice } from './shared-device'

/** One sign-in in one organisation. */
export interface SignIn {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
}

/** The actor of a signed-in account. */
export type SignedInActor = Extract<ServiceActor, { kind: 'user' | 'operator' }>

/** Whether the account holds a grant of Restro's team; read once per request. */
const holdsTeamGrant = cache(async (userId: string): Promise<boolean> => {
  const [row] = await getAuthDb()
    .select({ userId: operators.userId })
    .from(operators)
    .where(and(eq(operators.userId, userId), isNull(operators.revokedAt)))
    .limit(1)
  return row !== undefined
})

/** True when this sign-in acts as Restro's team in the organisation. */
export async function isRestroTeam(signIn: SignIn): Promise<boolean> {
  if (!(await holdsTeamGrant(signIn.userId))) return false
  return !(await onSharedDevice({ tenantId: signIn.tenantId, sessionId: signIn.sessionId }))
}

/** The actor for an account whose place on Restro's team has already been read. */
export function actorOfSignIn(
  signIn: Pick<SignIn, 'userId' | 'sessionId'>,
  restroTeam: boolean,
): SignedInActor {
  const { userId, sessionId } = signIn
  return { kind: restroTeam ? 'operator' : 'user', userId, sessionId }
}

/** The actor of this sign-in, for a read or a write in the organisation. */
export async function signedInActor(signIn: SignIn): Promise<SignedInActor> {
  return actorOfSignIn(signIn, await isRestroTeam(signIn))
}
