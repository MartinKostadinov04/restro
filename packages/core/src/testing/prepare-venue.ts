// An organisation, a venue with its first menu and its modules, or a deleted venue, for a test or a
// seed script that needs them before its own work starts. The writers in core/apply make them, asked
// for with the seed's authority, the organisation with the sign-up's own; whoever tests those
// writers calls them directly. No app or worker code may import it, or reach it through another
// file (dependency-cruiser: `prepare-venue-only-from-tests-and-seeds`,
// `set-up-never-reached-from-the-app`).
import type { DbPool, Venue } from '@restro/db'
import { seedAuthority } from '../access/seed-authority'
import { signUpAuthority } from '../access/sign-up'
import {
  type SetModulesInput,
  type SetOpenedModulesInput,
  setModules,
  setOpenedModules,
} from '../apply/modules'
import {
  type ProvisionedMenu,
  type ProvisionedTenant,
  type ProvisionVenueInput,
  provisionMenu,
  provisionTenant,
  provisionVenue,
} from '../apply/provision'
import { type ArchiveChecks, type ArchivedVenue, archiveVenue } from '../apply/venue-lifecycle'
import type { VenueModules } from '../modules'

/** The organisation, made if it is not there yet. */
export function prepareTenant(
  pool: DbPool,
  input: { readonly tenantId: string; readonly name: string },
): Promise<ProvisionedTenant> {
  return provisionTenant(pool, signUpAuthority(input.tenantId), input.name)
}

/** A venue of the organisation, without a menu. */
export function prepareVenue(
  pool: DbPool,
  tenantId: string,
  input: ProvisionVenueInput,
): Promise<Venue> {
  return provisionVenue(pool, seedAuthority(tenantId), input)
}

/** The venue's first menu, made if it has none yet. */
export function prepareMenu(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<ProvisionedMenu> {
  return provisionMenu(pool, seedAuthority(tenantId), venueId)
}

/** The modules the venue uses, switched as the owner would. */
export function prepareModules(
  pool: DbPool,
  tenantId: string,
  input: SetModulesInput,
): Promise<VenueModules> {
  return setModules(pool, seedAuthority(tenantId), input)
}

/** The modules Restro's team gave the venue access to. */
export function prepareOpenedModules(
  pool: DbPool,
  tenantId: string,
  input: SetOpenedModulesInput,
): Promise<VenueModules> {
  return setOpenedModules(pool, seedAuthority(tenantId), input)
}

/** The venue, deleted. */
export function prepareDeletedVenue(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  checks: ArchiveChecks,
): Promise<ArchivedVenue> {
  return archiveVenue(pool, seedAuthority(tenantId), venueId, checks)
}
