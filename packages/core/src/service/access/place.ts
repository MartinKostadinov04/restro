// Where somebody stands, from what the request has read of them (`facts.ts`): their role in the
// organisation, and what their roles at one venue open there. The web app's frame, its page guard
// and the checks that still ask by role answer from these, with no question of their own.

import { PERMISSION_KEYS, PERMISSION_LIST, type VenueKey } from '../../access'
import type { ActorFacts, HeldRole } from './facts'

/** The kind of role held for the whole organisation, `member` for somebody who has none. */
export type OrganizationRole = 'owner' | 'admin' | 'member'

/** The person's role in the organisation: what the unmoved checks ask of an account. */
export function organizationRoleIn(facts: ActorFacts): OrganizationRole {
  if (facts.ended) return 'member'
  const kinds = facts.roles.map(({ kind }) => kind)
  if (kinds.includes('owner')) return 'owner'
  return kinds.includes('admin') ? 'admin' : 'member'
}

/** What somebody's roles at one venue open there. */
export interface VenueRole {
  /** They have a role there which allows something. */
  readonly venueRole: boolean
  /**
   * Nothing beyond Staff and the DJ's queue: neither the Studio nor the settings open. Never true
   * beside `songsOnly`, which opens less still.
   */
  readonly staffOnly: boolean
  /** The DJ's own permissions and nothing beyond: Tonight does not open. */
  readonly songsOnly: boolean
}

const NO_ROLE: VenueRole = { venueRole: false, staffOnly: false, songsOnly: false }
const EVERYTHING: VenueRole = { venueRole: true, staffOnly: false, songsOnly: false }

/** The permissions to see a screen that a role gets from holding anything beyond `rule`'s. */
const seenBeyond = (rule: 'beyond_staff' | 'not_only_dj'): ReadonlySet<string> =>
  new Set(PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].today === rule))

const OF_THE_OFFICE = seenBeyond('beyond_staff')
const OF_TONIGHT = seenBeyond('not_only_dj')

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
 * What the person's own sign-in opens at a live venue of the organisation. A shared tablet is not a
 * person's sign-in, so it has no role by this: its venue and its own role say what it opens.
 */
export function venueRoleIn(facts: ActorFacts, venueId: string): VenueRole {
  const there = rolesAt(facts, venueId)
  if (there.some(({ kind }) => kind === 'owner')) return EVERYTHING
  const keys = there.flatMap((role) => (role.kind === 'owner' ? [] : role.keys))
  if (keys.length === 0) return NO_ROLE
  const songsOnly = !keys.some((key) => OF_TONIGHT.has(key))
  return {
    venueRole: true,
    staffOnly: !songsOnly && !keys.some((key) => OF_THE_OFFICE.has(key)),
    songsOnly,
  }
}
