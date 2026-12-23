// Whether a person may do something that belongs to the whole organisation, asked inside the
// transaction that does it: the one test, for the organisation form and for a venue's command that
// reaches what only the organisation's own people may change (D212; the permissions plan, §5).

import type { OrgKey } from '../../access'
import { standingIn, type WhyNot } from '../access'
import type { ServiceActor } from '../context'
import type { ReadOnly } from '../grants'
import type { RefusalCode } from '../results'

/** Who may make somebody an owner or end it: `owner.add`, `owner.remove`, and what does the same. */
export const OWNERS_PERMISSION = 'owner.owners' satisfies OrgKey

const REFUSED_AS: Record<WhyNot, RefusalCode> = {
  venue_missing: 'venue_missing',
  module_off: 'module_off',
  actor_unknown: 'actor_unknown',
  pin_required: 'pin_required',
  own_sign_in_required: 'own_sign_in_required',
  sign_in_again: 'sign_in_again',
  not_allowed: 'permission_denied',
}

/** Null when the person holds the permission for the whole organisation now, or why not. */
export async function refusalOf(
  tx: ReadOnly,
  sender: {
    readonly tenantId: string
    readonly actor: ServiceActor
    readonly signedInAt?: Date | undefined
    readonly now: Date
  },
  permission: OrgKey,
): Promise<RefusalCode | null> {
  const { tenantId, actor, signedInAt, now } = sender
  const standing = await standingIn(tx, { tenantId, actor, signedInAt, now })
  const reasons = standing.whyNot(permission, { venueId: null })
  // No role of theirs has it: said before "sign in again", which would not help them.
  const [reason] = reasons.includes('not_allowed') ? (['not_allowed'] as const) : reasons
  return reason === undefined ? null : REFUSED_AS[reason]
}
