// The authority a person's menu write hands to core (the permissions plan, §4): who they are, the
// venue they work at, and how core reads what they may do, inside its own transaction. The web app
// makes one per action. It never carries an answer read before the write.

import type { Authority, Purpose } from '../../access'
import { makeAuthority } from '../../access/closed'
import type { ServiceActor } from '../context'
import type { ReadOnly } from './facts'
import { standingIn } from './index'

export interface MenuPerson {
  readonly tenantId: string
  /** The venue they work at, whose menu this is. */
  readonly venueId: string
  /** Who is asked: an account, a person named on a tablet, or one of Restro's team. */
  readonly actor: ServiceActor
}

/** The author of an item put back as new: Restro's own hiding, done again (`held-items.ts`). */
const RESTRO_AUTHOR = 'system'

/**
 * True for the author this person's changes are recorded under. A person named on a tablet is
 * recorded under the account the tablet is signed in with, as the change log does today.
 */
function writesAs(actor: ServiceActor, author: string): boolean {
  switch (actor.kind) {
    case 'user':
      return author === `user:${actor.userId}`
    case 'operator':
      return author === `operator:${actor.userId}`
    case 'staff':
      return author.startsWith('user:')
    default:
      return false
  }
}

function personAuthority<P extends Purpose>(
  purpose: P,
  person: Omit<MenuPerson, 'venueId'> & { readonly venueId: string | null },
  more: { readonly fromVenueId?: string; readonly asRestro?: boolean } = {},
): Authority<P> {
  const { tenantId, venueId, actor } = person
  return makeAuthority({
    purpose,
    tenantId,
    venueId,
    fromVenueId: more.fromVenueId ?? null,
    signs: (source, author) =>
      source === 'manual' &&
      (writesAs(actor, author) || (more.asRestro === true && author === RESTRO_AUTHOR)),
    asks: {
      access: async (tx) => (await standingIn(tx as ReadOnly, { tenantId, actor })).access,
    },
  })
}

/** Editing a menu by hand: the composer, the item sheet, sold out, tags and the design. */
export function menuAuthority(person: MenuPerson): Authority<'edit'> {
  return personAuthority('edit', person)
}

/** Changing the organisation's own Styles, which belong to no venue. */
export function stylesAuthority(person: Omit<MenuPerson, 'venueId'>): Authority<'edit'> {
  return personAuthority('edit', { ...person, venueId: null })
}

/** Putting an item back as new: asked of the person, recorded as Restro's own hiding. */
export function putBackAsNewAuthority(person: MenuPerson): Authority<'edit'> {
  return personAuthority('edit', person, { asRestro: true })
}

/** Filling in from a file: core lets it write a description, a portion and a picture. */
export function fillAuthority(person: MenuPerson): Authority<'fill'> {
  return personAuthority('fill', person)
}

/** Undoing a fill in from a file. */
export function fillUndoAuthority(person: MenuPerson): Authority<'fill_undo'> {
  return personAuthority('fill_undo', person)
}

/** Copying a menu from another venue, or from the same one. */
export function copyAuthority(
  person: MenuPerson & { readonly fromVenueId: string },
): Authority<'copy'> {
  return personAuthority('copy', person, { fromVenueId: person.fromVenueId })
}
