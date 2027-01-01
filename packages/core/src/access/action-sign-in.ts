// The actions whose sign-in level is not the one of their permission (the permissions plan, §3). One
// permission can cover actions that differ: bringing a venue back asks less than deleting it. Each
// is named here with its reason, and a test holds the list. A check by name answers yes or no and
// never makes a proof (`Can`), so passing it opens that one action and no other writer. Pure data.

import type { SignInLevel } from './entry'
import type { PermissionKey } from './list'

interface ActionSignIn {
  readonly key: PermissionKey
  readonly signIn: SignInLevel
  readonly why: string
}

export const ACTION_SIGN_IN = {
  'venue.restore': {
    key: 'owner.venue_delete',
    signIn: 'own',
    why: 'Nothing is lost by it, and the venue comes back unpublished: no password is asked again.',
  },
  'account.return': {
    key: 'account.connect',
    signIn: 'own',
    why: "The provider's own form can take longer than 15 minutes; the return only reads the account back.",
  },
} as const satisfies Record<string, ActionSignIn>

/** An action with a sign-in level of its own. */
export type ActionName = keyof typeof ACTION_SIGN_IN

/** The permission an action asks. */
export type KeyOfAction<A extends ActionName> = (typeof ACTION_SIGN_IN)[A]['key']
