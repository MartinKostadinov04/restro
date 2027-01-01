// Where somebody stands, from what the request has read of them (`facts.ts`): their role in the
// organisation, and what their roles at one venue open there. The web app's frame, its page guard
// and the checks that still ask by role answer from these, with no question of their own.

import { PERMISSION_KEYS, PERMISSION_LIST, type VenueKey } from '../../access'
import { newPermissionsOfRole } from '../../access/today'
import { DEFAULT_ROLE_PERMISSIONS } from '../permissions'
import type { ActorFacts, HeldRole } from './facts'

/** The kind of role held for the whole organisation, `member` for somebody who has none. */
export type OrganizationRole = 'owner' | 'admin' | 'member'

/** What a check that still asks for an owner or admin stands for in the new list. */
const OF_THE_ORGANISATION = PERMISSION_KEYS.filter(
  (key) => PERMISSION_LIST[key].today === 'owner_or_admin',
)

/**
 * The person's role in the organisation: what the unmoved checks ask of an account. An Admin role the
 * club has taken some of that out of must not get it back through one of them.
 */
export function organizationRoleIn(facts: ActorFacts): OrganizationRole {
  if (facts.ended) return 'member'
  if (facts.roles.some(({ kind }) => kind === 'owner')) return 'owner'
  const admin = facts.roles.some(
    (role) => role.kind === 'admin' && OF_THE_ORGANISATION.every((key) => role.keys.includes(key)),
  )
  return admin ? 'admin' : 'member'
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

/** The DJ's queue, and the ordering pause the door to new requests reuses (D171). */
const THE_QUEUE: ReadonlySet<string> = new Set(newPermissionsOfRole(['songs.queue']))
const THE_DJS: ReadonlySet<string> = new Set(
  newPermissionsOfRole(['songs.queue', 'ordering.pause']),
)
/** What Restro ships as Staff, with the DJ's queue. What a venue makes of its Staff role is not this. */
const THE_STAFFS: ReadonlySet<string> = new Set(
  newPermissionsOfRole([...DEFAULT_ROLE_PERMISSIONS.staff, 'songs.queue']),
)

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
  // By what the role holds and not by what it lacks: one that holds the menu and nothing of the
  // night is neither, and opens the screens it holds.
  const songsOnly = keys.some((key) => THE_QUEUE.has(key)) && keys.every((key) => THE_DJS.has(key))
  return {
    venueRole: true,
    staffOnly: !songsOnly && keys.every((key) => THE_STAFFS.has(key)),
    songsOnly,
  }
}
