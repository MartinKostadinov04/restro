// The proof of a sign-up: whoever is making a new organisation holds no role in it yet, so there is
// no permission to ask and no job behind it. It makes that organisation's own row, if there is none
// yet, and nothing else: it answers no permission and signs no change. For the sign-up alone
// (dependency-cruiser: `sign-up-proof-only-from-sign-up`).

import { type Authority, makeAuthority, makeNoAccess } from './closed'

/** For the one organisation that is being made now, by the id Better Auth just gave it. */
export function signUpAuthority(tenantId: string): Authority<'sign_up'> {
  return makeAuthority({
    purpose: 'sign_up',
    tenantId,
    venueId: null,
    signs: () => false,
    asks: { access: () => Promise.resolve(makeNoAccess(tenantId)) },
  })
}
