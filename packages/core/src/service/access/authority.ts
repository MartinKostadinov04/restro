// The authority a person's menu write hands to core (the permissions plan, §4): who they are, the
// venue they work at, and how core reads what they may do, inside its own transaction. The web app
// makes one per action. It never carries an answer read before the write.

import type { Authority, Purpose } from '../../access'
import { makeAuthority } from '../../access/closed'
import type { PersonActor } from '../../change-set'
import { actorText, type ServiceActor } from '../context'
import type { ReadOnly } from './facts'
import { standingIn } from './index'

export interface MenuPerson {
  readonly tenantId: string
  /** The venue they work at, whose menu this is. */
  readonly venueId: string
  /** Who is asked: an account, a person named on a tablet, or one of Restro's team. */
  readonly actor: ServiceActor
  /**
   * For a person named on a tablet: the account the tablet is signed in with, which their changes are
   * recorded under. From the server's own sign-in, never from the browser; without it such a person
   * writes nothing.
   */
  readonly account?: PersonActor
}

/** Who works on what a venue is made of: its tables, codes, menus, tags and languages. */
export interface PlacePerson extends Omit<MenuPerson, 'account'> {
  /** When they last entered their password: some of these need it to be recent. */
  readonly signedInAt: Date | undefined
}

/** The author of an item put back as new: Restro's own hiding, done again (`held-items.ts`). */
const RESTRO_AUTHOR = 'system'

/**
 * The author this person's changes are recorded under, or undefined for somebody who writes nothing.
 * A person named on a tablet is recorded under the account the tablet is signed in with, as the
 * change log does today.
 */
function authorOf({ actor, account }: Pick<MenuPerson, 'actor' | 'account'>): string | undefined {
  switch (actor.kind) {
    case 'user':
    case 'operator':
      return actorText(actor)
    case 'staff':
      return account
    default:
      return undefined
  }
}

function personAuthority<P extends Purpose>(
  purpose: P,
  person: Omit<MenuPerson, 'venueId'> & { readonly venueId: string | null },
  more: { readonly fromVenueId?: string; readonly asRestro?: boolean } = {},
): Authority<P> {
  const { tenantId, venueId, actor } = person
  const author = authorOf(person)
  return makeAuthority({
    purpose,
    tenantId,
    venueId,
    fromVenueId: more.fromVenueId ?? null,
    author,
    signs: (source, stated) =>
      source === 'manual' &&
      ((author !== undefined && stated === author) ||
        (more.asRestro === true && stated === RESTRO_AUTHOR)),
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

/** Storing a picture, which belongs to no venue: core asks for a permission that uses pictures. */
export function pictureAuthority(person: Omit<MenuPerson, 'venueId'>): Authority<'edit'> {
  return personAuthority('edit', { ...person, venueId: null })
}

/** Putting an item back as new: asked of the person, recorded as Restro's own hiding. */
export function putBackAsNewAuthority(person: MenuPerson): Authority<'edit'> {
  return personAuthority('edit', person, { asRestro: true })
}

/** Filling in from a file: core lets it write the fields of the list of kinds (`fill-kinds.ts`). */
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

/**
 * Working on a venue's tables, areas, codes, menu routes, menu list, tags and languages: each writer
 * asks its own permission. It signs no change set, so it writes nothing on a menu.
 */
export function placeAuthority(person: PlacePerson): Authority<'edit'> {
  return signsNothing(person)
}

/**
 * Working on the organisation itself: its name and address, the systems it uses, opening a venue and
 * deleting one. Those permissions belong to no venue, so this names none; asked for a venue's, each
 * writer still asks at the venue of its row.
 */
export function organizationAuthority(person: Omit<PlacePerson, 'venueId'>): Authority<'edit'> {
  return signsNothing({ ...person, venueId: null })
}

function signsNothing({
  tenantId,
  venueId,
  actor,
  signedInAt,
}: Omit<PlacePerson, 'venueId'> & { readonly venueId: string | null }): Authority<'edit'> {
  return makeAuthority({
    purpose: 'edit',
    tenantId,
    venueId,
    author: authorOf({ actor }),
    signs: () => false,
    asks: {
      access: async (tx) =>
        (await standingIn(tx as ReadOnly, { tenantId, actor, signedInAt })).access,
    },
  })
}
