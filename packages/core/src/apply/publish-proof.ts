// The proofs of the reads about publishing (the permissions plan, §4). The history and the held
// publishes are publishing's own and take `publish.see`. How a menu stands and how its publish is
// getting on is also shown on Reservations, which a venue opens to people who have nothing to do
// with publishing, so those reads take that screen's proof too. A draft is also what the Studio
// previews.

import type { Can } from '../access'
import { placeOf } from './place-check'

/** For how a venue's menus stand and how a publish is getting on. */
export type PublishStateProof = Can<'publish.see'> | Can<'bookings.see'>

/** For a menu's draft: whoever may see how it stands, and whoever sees the menu itself. */
export type DraftProof = PublishStateProof | Can<'menu.see'>

/** The place the proof is for: never a venue named beside it. */
export function placeOfPublishing(can: DraftProof): {
  readonly tenantId: string
  readonly venueId: string
} {
  switch (can.key) {
    case 'bookings.see':
      return placeOf(can, 'bookings.see')
    case 'menu.see':
      return placeOf(can, 'menu.see')
    case 'publish.see':
      return placeOf(can, 'publish.see')
  }
}
