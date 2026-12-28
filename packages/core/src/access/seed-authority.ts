// The authority of the seed and demo scripts and of tests: any source and author, nobody asked. No
// app or worker code may import it (dependency-cruiser: `seed-authority-only-from-tests-and-seeds`).

import { type Authority, makeAuthority, type Purpose } from './closed'

/**
 * May write anything in one organisation. A bulk writer's purpose needs the venue it works at, as
 * the real one does: core still limits what that writer may write.
 */
export function seedAuthority(tenantId: string): Authority<'edit'>
export function seedAuthority<P extends Purpose>(
  tenantId: string,
  purpose: P,
  venues: { readonly venueId: string; readonly fromVenueId?: string },
): Authority<P>
export function seedAuthority(
  tenantId: string,
  purpose: Purpose = 'edit',
  venues: { readonly venueId: string | null; readonly fromVenueId?: string } = { venueId: null },
): Authority {
  return makeAuthority({
    purpose,
    tenantId,
    ...venues,
    signs: () => true,
    asks: { reason: 'seed' },
  })
}
