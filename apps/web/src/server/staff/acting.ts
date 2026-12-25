// Who acts when a signed-in account does something, answered in one place (D211, #1226): Restro's
// team as `operator`, everybody else as `user`, both with the sign-in they came through. Every
// read and write of the web app that names the account asks here, so that what the team may do and
// how its changes are recorded cannot differ from screen to screen. The person a PIN names on a
// shared device is not an account: `personAtSharedDevice` and `identifyAtSharedDevice` name them.
//
// Restro's team is an account with an unrevoked `operators` row (`team.ts`). A shared device is
// never the team's own sign-in, whosever account it was paired with (D122 §7): what is done there
// stays the account's. The answer opens nothing by itself: the service path and the worker read
// the grant, the session and the device again.
import type { ActorFacts, ServiceActor } from '@restro/core/service'

import { factsOfSignIn } from './facts'
import { isTeamSignIn } from './team'

/** One sign-in in one organisation. */
export interface SignIn {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
  /** What this request has read of the sign-in there, if the caller has it (`staff/facts.ts`). */
  readonly facts?: ActorFacts | undefined
}

/** The actor of a signed-in account. */
export type SignedInActor = Extract<ServiceActor, { kind: 'user' | 'operator' }>

/** True when this sign-in acts as Restro's team in the organisation. */
export async function isRestroTeam(signIn: SignIn): Promise<boolean> {
  const { team, tablet } = await factsOfSignIn(signIn)
  // Asked again only of the team: a grant that is too old for this sign-in is none (`team.ts`).
  return team && tablet === null && (await isTeamSignIn(signIn.userId, signIn.sessionId))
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
