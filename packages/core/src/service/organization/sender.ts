// Whether a person may do something that belongs to the whole organisation, asked inside the
// transaction that does it: the one test, for the organisation form and for a venue's command that
// reaches what only the organisation's own people may change (D212; the permissions plan, §5).

import type { OrgKey } from '../../access'
import { type Standing, standingIn, type WhyNot } from '../access'
import type { ServiceActor } from '../context'
import type { ReadOnly } from '../grants'
import type { RefusalCode } from '../results'
import type { HeldAssignment } from '../roles-held'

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

/**
 * Whether somebody of this standing may take these roles away from the person who has them (the
 * permissions plan, §5): an owner's only if `owner.remove` would take them, anybody else's if they
 * hold everything the roles do, place by place.
 */
export function mayEndRoles(
  standing: Standing,
  held: readonly Pick<HeldAssignment, 'kind' | 'venueId' | 'permissions'>[],
): boolean {
  if (held.length === 0) return true
  return held.some(({ kind }) => kind === 'owner')
    ? standing.whyNot(OWNERS_PERMISSION, { venueId: null }).length === 0
    : standing.holdsAllOf(held.map(({ venueId, permissions }) => ({ venueId, keys: permissions })))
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
