// The authority of the seed and demo scripts and of tests: any source and author, nobody asked. No
// app or worker code may import it (dependency-cruiser: `seed-authority-only-from-tests-and-seeds`).

import {
  type Authority,
  type Can,
  type JobPurpose,
  makeAuthority,
  type Purpose,
  passedCan,
} from './closed'
import type { OrgKey, VenueKey } from './list'

/**
 * May write anything in one organisation. A bulk writer's purpose needs the venue it works at, as
 * the real one does: core still limits what that writer may write. A job's purpose may leave it out.
 */
export function seedAuthority(tenantId: string): Authority<'edit'>
export function seedAuthority<P extends JobPurpose>(tenantId: string, purpose: P): Authority<P>
export function seedAuthority<P extends Purpose>(
  tenantId: string,
  purpose: P,
  venues: {
    readonly venueId: string
    readonly fromVenueId?: string
    /** Who a decision under it is recorded as; `system` when left out. */
    readonly author?: string
  },
): Authority<P>
export function seedAuthority(
  tenantId: string,
  purpose: Purpose = 'edit',
  venues: {
    readonly venueId: string | null
    readonly fromVenueId?: string
    readonly author?: string
  } = { venueId: null },
): Authority {
  return makeAuthority({
    purpose,
    tenantId,
    author: 'system',
    ...venues,
    signs: () => true,
    asks: { reason: 'seed' },
  })
}

/** The proof of one permission at one venue, for a read or a helper that takes one. Nobody asked. */
export function seedCan<K extends VenueKey>(key: K, tenantId: string, venueId: string): Can<K>
export function seedCan(key: VenueKey, tenantId: string, venueId: string): Can<VenueKey> {
  return passedCan(key, { tenantId, venueId }, { kind: 'system', reason: 'seed' })
}

/** The same for a permission of the whole organisation. */
export function seedOrganizationCan<K extends OrgKey>(key: K, tenantId: string): Can<K>
export function seedOrganizationCan(key: OrgKey, tenantId: string): Can<OrgKey> {
  return passedCan(key, { tenantId, venueId: null }, { kind: 'system', reason: 'seed' })
}
