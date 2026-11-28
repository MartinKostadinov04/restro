// Where the Design page is (D129), and the Studio it goes back to: the open menu travels both ways.
import { venuePath } from '@restro/core'

/** The Design page of a venue, showing `menu` (else the live one). */
export function designPagePath(venueId: string, menu: string | null): string {
  return venuePath(venueId, 'design', { menu })
}

/** The Studio of a venue, on `menu` (else the live one). */
export function studioPath(venueId: string, menu: string | null): string {
  return venuePath(venueId, 'studio', { menu })
}
