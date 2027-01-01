// Who may change whom (D212; the permissions plan, §5): the one place that compares what the person
// who acts holds with what a change gives and with whom it touches. Every people, role and tablet
// command asks it, after the organisation's row is locked (`organizationLock` in `definition.ts`), so
// two changes at once are compared one after the other, each against what the one before it left.
//
// It compares what people hold, place by place, and never a role's name. The one role it knows is
// Owner, which holds everything a club can: only somebody who may add and end owners touches one.

import { isPermissionKey, PERMISSION_LIST, type PermissionKey, type Where } from '../access'
import type { Power, RoleThere, Standing } from './access'
import { refused, type ServiceResult } from './results'
import type { HeldAssignment } from './roles-held'

/** Whoever holds it adds and ends owners. It is the Owner role's alone: no other role takes it. */
export const OWNERS_PERMISSION = 'owner.owners' satisfies PermissionKey

/** A place a role counts at: a venue, or null for the whole organisation. */
export type Place = string | null

/** A role somebody has, as far as power over them goes. */
export type HeldThere = Pick<HeldAssignment, 'kind' | 'venueId' | 'permissions'>

/** One change, in what it asks of the person who makes it. */
export interface Change {
  /** The command's own permission, at every place the change counts. */
  readonly asks?: readonly { readonly key: PermissionKey; readonly at: Iterable<Place> }[]
  /** What somebody, or a tablet, gets by it, and where. */
  readonly gives?: readonly RoleThere[]
  /** Everybody it changes or shows something private of, each with every role they have. */
  readonly people?: Iterable<readonly HeldThere[]>
}

/** Why somebody may not make a change; `reason` tells the screen which rule it was. */
export interface PowerRefusal {
  readonly code: 'permission_not_held' | 'permission_denied'
  readonly reason:
    | 'gives_more_than_held'
    /** They lack the command's own permission at a place it counts. */
    | 'not_allowed_there'
    /** Somebody it changes holds something they don't. */
    | 'person_holds_more'
}

/**
 * Whether somebody of this standing may change a person who has these roles. One at a deleted venue
 * counts too, because the venue may be brought back: nobody holds anything there but what they hold
 * for the whole organisation.
 */
export function mayChangePerson(standing: Power, held: readonly HeldThere[]): boolean {
  if (held.some(({ kind }) => kind === 'owner')) {
    return standing.whyNot(OWNERS_PERMISSION, { venueId: null }).length === 0
  }
  return standing.holdsAllOf(
    held.map(({ venueId, permissions }) => ({ venueId, keys: permissions })),
  )
}

/**
 * Whether somebody of this standing may give these. A permission this version doesn't know is a later
 * one's, and nobody can say here who holds it: a role that contains one is given by nobody.
 */
export const mayGive = (standing: Power, gives: readonly RoleThere[]): boolean =>
  gives.every(({ keys }) => keys.every(isPermissionKey)) && standing.holdsAllOf(gives)

/**
 * Whether they may use this permission there. A venue's permission asked for the whole organisation
 * has to be held for the whole organisation; so does one at a venue that was deleted, which gives
 * nobody anything of its own.
 */
export function mayAt(standing: Standing, key: PermissionKey, place: Place): boolean {
  if (place === null && PERMISSION_LIST[key].place !== 'org') {
    return standing.holdsAllOf([{ venueId: null, keys: [key] }])
  }
  const why = standing.whyNot(key, { venueId: place } as Where<PermissionKey>)
  return why.every((reason) => reason === 'venue_missing')
}

/** Null when they may make the change, or the rule it breaks. */
export function powerRefusal(
  standing: Standing,
  { asks = [], gives = [], people = [] }: Change,
): PowerRefusal | null {
  if (!mayGive(standing, gives)) {
    return { code: 'permission_not_held', reason: 'gives_more_than_held' }
  }
  if (!asks.every(({ key, at }) => [...at].every((place) => mayAt(standing, key, place)))) {
    return { code: 'permission_denied', reason: 'not_allowed_there' }
  }
  if (![...people].every((held) => mayChangePerson(standing, held))) {
    return { code: 'permission_denied', reason: 'person_holds_more' }
  }
  return null
}

/** The answer of a command that `powerRefusal` stopped. */
export const refusedBy = ({ code, reason }: PowerRefusal): ServiceResult =>
  refused(null, code, { reason })

/**
 * What writing these permissions into a role gives at the places it is used. One that counts only
 * for the whole organisation does nothing at a venue, but the role may be given more widely later,
 * so whoever writes it in has to hold it for the whole organisation now.
 */
export function givenByRole(keys: readonly string[], at: Iterable<Place>): RoleThere[] {
  const list: Readonly<Record<string, { readonly place: string } | undefined>> = PERMISSION_LIST
  const wide = keys.filter((key) => list[key]?.place === 'org')
  return [
    ...[...at].map((venueId) => ({ venueId, keys })),
    ...(wide.length === 0 ? [] : [{ venueId: null, keys: wide }]),
  ]
}
