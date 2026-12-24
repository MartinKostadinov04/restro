// What one request knows of the sign-in it came with: the person, their roles and where, the shared
// tablet it is, and whether it is Restro's team's (core's `loadFacts`). Every check of a request
// answers from the same facts, so an open screen asks for permissions once and not once a panel
// (the permissions plan, §8).
//
// `getAccess` reads them and hands them on in `SignedIn.facts`; whoever takes a `SignIn` passes them
// along. React's `cache` covers a caller that has none while a page is drawn, but not in a server
// action or a route, which is why they are passed. Nothing is kept from one request to the next, and
// a write never uses them: core asks again inside its transaction.
import { type ActorFacts, loadFacts } from '@restro/core/service'
import { cache } from 'react'

import { getPool } from '../db'

const loadOnce = cache(
  (tenantId: string, userId: string, sessionId: string): Promise<ActorFacts> =>
    loadFacts(getPool(), tenantId, { userId, sessionId }),
)

/** The facts of a sign-in in an organisation: the caller's own if it has them, else read here. */
export async function factsOfSignIn(signIn: {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<ActorFacts> {
  const { tenantId, userId, sessionId, facts } = signIn
  // Another sign-in's facts, or another organisation's, are none of this one's.
  const own =
    facts?.tenantId === tenantId &&
    facts.who.sessionId === sessionId &&
    'userId' in facts.who &&
    facts.who.userId === userId
  return own ? facts : loadOnce(tenantId, userId, sessionId)
}

/** The shared tablet a sign-in is, with its venue and the name the owner gave it; null for none. */
export async function tabletOfSignIn(
  signIn: Parameters<typeof factsOfSignIn>[0],
): Promise<{ readonly venueId: string; readonly name: string } | null> {
  const { tablet } = await factsOfSignIn(signIn)
  return tablet === null ? null : { venueId: tablet.venueId, name: tablet.name }
}
