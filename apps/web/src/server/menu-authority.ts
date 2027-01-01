// The authority a signed-in person's menu write hands to core (the permissions plan, §4): who they
// are at which venue. Core asks what the change needs through it, inside its own transaction, so
// nothing the browser sent or this request read earlier decides. Tonight, where a PIN may name
// somebody else than the account, makes its own from the actor it already has.
import type { Authority } from '@restro/core/apply'
import { ApplyError } from '@restro/core/apply'
import {
  copyAuthority,
  fillAuthority,
  fillUndoAuthority,
  menuAuthority,
  organizationAuthority,
  pictureAuthority,
  placeAuthority,
  putBackAsNewAuthority,
  stylesAuthority,
} from '@restro/core/service'

import { type SignIn, signedInActor } from './staff/acting'

/** True when core refused a menu write because the person may not make it. */
export function refusedPermission(error: unknown): boolean {
  return error instanceof ApplyError && error.code === 'not_allowed'
}

/** A signed-in person, and the venue they work at. */
export interface SignInAt extends SignIn {
  readonly venueId: string
}

async function personAt(signIn: SignInAt) {
  const { tenantId, venueId } = signIn
  return { tenantId, venueId, actor: await signedInActor(signIn) }
}

/** For editing a menu by hand. */
export async function menuAuthorityOf(signIn: SignInAt): Promise<Authority<'edit'>> {
  return menuAuthority(await personAt(signIn))
}

/**
 * For the writes that ask their own permission and are no menu change: tables, areas, codes, menu
 * routes, the menu list, tags, languages, the venue itself, its modules and its guest services. Some
 * ask for a password entered lately, so it says when that was (undefined counts as long ago).
 */
export async function placeAuthorityOf(
  signIn: SignInAt & { readonly signedInAt: Date | undefined },
): Promise<Authority<'edit'>> {
  return placeAuthority({ ...(await personAt(signIn)), signedInAt: signIn.signedInAt })
}

/**
 * For the writes that ask about the organisation itself, at none of its venues: its name and
 * address, the systems it uses, adding a venue, deleting one and bringing it back. `signedInAt` is read as in
 * `placeAuthorityOf`.
 */
export async function organizationAuthorityOf(
  signIn: SignIn & { readonly signedInAt: Date | undefined },
): Promise<Authority<'edit'>> {
  const { tenantId, signedInAt } = signIn
  return organizationAuthority({ tenantId, actor: await signedInActor(signIn), signedInAt })
}

/** For putting an item back as new, which is recorded as Restro's own hiding. */
export async function putBackAsNewAuthorityOf(signIn: SignInAt): Promise<Authority<'edit'>> {
  return putBackAsNewAuthority(await personAt(signIn))
}

/** For the organisation's own Styles, which belong to no venue. */
export async function stylesAuthorityOf(signIn: SignIn): Promise<Authority<'edit'>> {
  return stylesAuthority({ tenantId: signIn.tenantId, actor: await signedInActor(signIn) })
}

/** For storing a picture, which belongs to no venue. */
export async function pictureAuthorityOf(signIn: SignIn): Promise<Authority<'edit'>> {
  return pictureAuthority({ tenantId: signIn.tenantId, actor: await signedInActor(signIn) })
}

/** For filling in from a file. */
export async function fillAuthorityOf(signIn: SignInAt): Promise<Authority<'fill'>> {
  return fillAuthority(await personAt(signIn))
}

/** For undoing a fill in from a file. */
export async function fillUndoAuthorityOf(signIn: SignInAt): Promise<Authority<'fill_undo'>> {
  return fillUndoAuthority(await personAt(signIn))
}

/** For copying a menu to the venue they work at. */
export async function copyAuthorityOf(
  signIn: SignInAt & { readonly fromVenueId: string },
): Promise<Authority<'copy'>> {
  return copyAuthority({ ...(await personAt(signIn)), fromVenueId: signIn.fromVenueId })
}
