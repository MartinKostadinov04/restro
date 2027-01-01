// An organisation, a venue and its first menu, for a test or a seed script that needs them to exist
// before its own work starts. The writers in core/apply make them; whoever tests those writers calls
// them directly. No app or worker code may import it (dependency-cruiser:
// `prepare-venue-only-from-tests-and-seeds`).
import type { DbPool, Venue } from '@restro/db'
import {
  type ProvisionedMenu,
  type ProvisionedTenant,
  type ProvisionTenantInput,
  type ProvisionVenueInput,
  provisionMenu,
  provisionTenant,
  provisionVenue,
} from '../apply/provision'

/** The organisation, made if it is not there yet. */
export function prepareTenant(
  pool: DbPool,
  input: ProvisionTenantInput,
): Promise<ProvisionedTenant> {
  return provisionTenant(pool, input)
}

/** A venue of the organisation, without a menu. */
export function prepareVenue(
  pool: DbPool,
  tenantId: string,
  input: ProvisionVenueInput,
): Promise<Venue> {
  return provisionVenue(pool, tenantId, input)
}

/** The venue's first menu, made if it has none yet. */
export function prepareMenu(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<ProvisionedMenu> {
  return provisionMenu(pool, tenantId, venueId)
}
