// Where somebody stands, from what the request has read of them (`facts.ts`): whether their roles
// give them anything at a venue or across the organisation. The web app's frame and its page guard
// answer from these, with no question of their own.

import { PERMISSION_LIST, type PermissionKey, type VenueKey } from '../../access'
import type { ActorFacts, HeldRole } from './facts'

/** The roles the person's own sign-in has at a venue; none on a shared tablet, which is no person's. */
function rolesAt(facts: ActorFacts, venueId: string): readonly HeldRole[] {
  if (!facts.member || facts.ended || facts.tablet !== null) return []
  return facts.roles.filter((role) => role.venueId === null || role.venueId === venueId)
}

/**
 * Whether one of these roles, all at the venue it is about, holds `key`: an Owner's holds
 * everything. For who may be told something, as `deliver.ts` asks it of many people at once; never
 * for a door. It answers as the permission check does (`role-grants.test.ts`).
 */
export function rolesHold(roles: readonly HeldRole[], key: VenueKey): boolean {
  return roles.some((role) => role.kind === 'owner' || role.keys.includes(key))
}

/** Whether one of the person's own roles at a live venue of the organisation holds `key`. */
export function holdsAtVenue(facts: ActorFacts, venueId: string, key: VenueKey): boolean {
  return rolesHold(rolesAt(facts, venueId), key)
}

/**
 * Whether the person's own sign-in has a role at a live venue of the organisation which allows
 * something. A shared tablet is not a person's sign-in, so it has none by this: its venue and its
 * own role say what it opens.
 */
export function holdsRoleIn(facts: ActorFacts, venueId: string): boolean {
  return rolesAt(facts, venueId).some((role) => role.kind === 'owner' || role.keys.length > 0)
}

/** Whether a role the person holds for the whole organisation gives a permission of the organisation. */
export function holdsOfOrganization(facts: ActorFacts): boolean {
  if (!facts.member || facts.ended || facts.tablet !== null) return false
  return facts.roles.some(
    (role) =>
      role.venueId === null &&
      (role.kind === 'owner' ||
        role.keys.some((key) => PERMISSION_LIST[key as PermissionKey]?.place === 'org')),
  )
}
