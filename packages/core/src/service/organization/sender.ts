// Whether a person may do something that belongs to the whole organisation, asked inside the
// transaction that does it, for the organisation form (D212). Who may change whom is `power.ts`.

import type { OrgKey } from '../../access'
import { standingIn, type WhyNot } from '../access'
import { isFreshSignIn, type ServiceActor } from '../context'
import { type ReadOnly, sharedDeviceVenueOf } from '../grants'
import type { RefusalCode } from '../results'

const REFUSED_AS: Record<WhyNot, RefusalCode> = {
  venue_missing: 'venue_missing',
  module_off: 'module_off',
  actor_unknown: 'actor_unknown',
  pin_required: 'pin_required',
  own_sign_in_required: 'own_sign_in_required',
  sign_in_again: 'sign_in_again',
  not_allowed: 'permission_denied',
}

interface Sender {
  readonly tenantId: string
  readonly actor: ServiceActor
  readonly signedInAt?: Date | undefined
  readonly now: Date
}

/** Null when the person holds the permission for the whole organisation now, or why not. */
export async function refusalOf(
  tx: ReadOnly,
  sender: Sender,
  permission: OrgKey,
): Promise<RefusalCode | null> {
  const { tenantId, actor, signedInAt, now } = sender
  const standing = await standingIn(tx, { tenantId, actor, signedInAt, now })
  const reasons = standing.whyNot(permission, { venueId: null })
  // No role of theirs has it: said before "sign in again", which would not help them.
  const [reason] = reasons.includes('not_allowed') ? (['not_allowed'] as const) : reasons
  return reason === undefined ? null : REFUSED_AS[reason]
}

/**
 * Null when somebody may change something of their own: signed in themselves, lately, and not on a
 * shared device, where the sign-in is everybody's.
 */
export async function ownRefusalOf(
  tx: ReadOnly,
  { tenantId, actor, signedInAt, now }: Sender,
): Promise<RefusalCode | null> {
  if (actor.kind !== 'user') return 'own_sign_in_required'
  if ((await sharedDeviceVenueOf(tx, tenantId, actor.sessionId)) !== null) {
    return 'own_sign_in_required'
  }
  return signedInAt !== undefined && isFreshSignIn(signedInAt, now) ? null : 'sign_in_again'
}
