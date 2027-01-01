'use server'

// The server actions of Settings -> Integrations and of a venue's Menu source card (adjustments I1
// and I2): thin wrappers. Each checks who is asking (`requireTenant`: the tenant is the person's
// organisation, never the request's), for the venue's card that the venue is theirs, and whether
// their role may manage the integration, checks the input with Zod, and calls service.ts. After a
// write the pages that show it are revalidated, so the client gets the fresh page in the same
// round trip.
//
// The password: it arrives in `addInstanceAction`'s and `saveConnectionAction`'s input, is handed
// to the service to be sealed, and goes no further. It is never logged (errors are logged through
// `logError`, which prints an error's class and message, and nothing here puts input in a
// message), never returned, and never stored in the clear.
import { idSchema } from '@restro/core'
import type { Authority } from '@restro/core/apply'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { revalidateAllVenueScreens, revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from '../drawn-organization'
import { serverEnv } from '../env'
import { signInTooOld } from '../fresh-sign-in'
import { enqueueJobIn } from '../jobs'
import { logError } from '../log'
import { organizationAuthorityOf, placeAuthorityOf } from '../menu-authority'
import { personRecord } from '../restro-record'
import { canManageIntegration } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { getVenue } from '../venues'
import {
  addInstance,
  checkConnection,
  type IntegrationScope,
  type IntegrationServices,
  removeInstance,
  renameInstance,
  saveConnection,
  saveInstanceSettings,
  saveSystems,
  saveVenueSource,
  syncAll,
  syncNow,
  type VenueScope,
} from './service'
import type { IntegrationActionResult } from './view'

const venueId = idSchema('vn')
const integrationId = idSchema('in')

const Credentials = {
  host: z.string().min(1).max(300),
  user: z.string().min(1).max(256),
  password: z.string().min(1).max(1024),
}
const Systems = z.strictObject({
  organizationId: DrawnOrganizationId,
  systems: z.array(z.string().min(1).max(64)).max(32),
})
const NewInstance = z.strictObject({
  organizationId: DrawnOrganizationId,
  kind: z.string().min(1).max(64),
  name: z.string().max(200).optional(),
  ...Credentials,
})
const Connect = z.strictObject({ integrationId, ...Credentials })
const Rename = z.strictObject({ integrationId, name: z.string().min(1).max(200) })
const InstanceOnly = z.strictObject({ integrationId })
// What a connector's settings card sends: the connector checks it (its own Zod schema), the action
// only bounds its size.
const Settings = z.record(z.string().max(64), z.unknown())
const InstanceSettings = z.strictObject({ integrationId, settings: Settings })
const VenueOnly = z.strictObject({ venueId })
const VenueSource = z.strictObject({ venueId, settings: Settings })

const INVALID: IntegrationActionResult = { ok: false, error: 'invalid' }
const NOT_FOUND: IntegrationActionResult = { ok: false, error: 'not_found' }
const NOT_ALLOWED: IntegrationActionResult = { ok: false, error: 'not_allowed' }
const FRESH = { fresh: true } as const

const services = (): IntegrationServices => ({
  sealPublicKey: serverEnv().SEAL_PUBLIC_KEY,
  enqueueIn: enqueueJobIn,
})

/** What an organisation-wide write changes on screen: the Settings page and the pages that list instances. */
function revalidateOrganisation(): void {
  revalidatePath('/settings/integrations')
  revalidatePath('/venues')
  revalidateAllVenueScreens()
}

type OrganisationRun = (
  scope: IntegrationScope,
  services: IntegrationServices,
  authority: Authority<'edit'>,
) => Promise<IntegrationActionResult>

/**
 * Runs one organisation-wide action for the signed-in person's organisation; one that names no
 * instance also says which organisation it was drawn in.
 */
async function performOrganisation(
  run: OrganisationRun,
  options?: { readonly fresh?: boolean },
): Promise<IntegrationActionResult>
async function performOrganisation(
  run: OrganisationRun,
  options: { readonly fresh?: boolean; readonly drawnIn: string },
): Promise<IntegrationActionResult | OtherOrganization>
async function performOrganisation(
  run: OrganisationRun,
  { fresh = false, drawnIn }: { readonly fresh?: boolean; readonly drawnIn?: string } = {},
): Promise<IntegrationActionResult | OtherOrganization> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    if (drawnIn !== undefined && drawnIn !== organization.id) return OTHER_ORGANIZATION
    // A shared tablet works Tonight; a POS needs the person's own sign-in (RR-84).
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) return NOT_ALLOWED
    // The systems list and an instance's credentials ask for the password after 15 min (D122 §7).
    if (fresh && signInTooOld(signedInAt)) return { ok: false, error: 'sign_in_again' }
    const signIn = { tenantId: organization.id, userId: user.id, sessionId }
    const { trace } = await personRecord(signIn)
    const scope: IntegrationScope = {
      pool: getPool(),
      tenantId: organization.id,
      canManage: canManageIntegration(organization.role),
      trace,
    }
    const result = await run(
      scope,
      services(),
      await organizationAuthorityOf({ ...signIn, signedInAt }),
    )
    if (result.ok) revalidateOrganisation()
    return result
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('integration_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** Runs one action for a venue of the signed-in person's organisation. */
async function performVenue(
  venue: string,
  run: (
    scope: VenueScope,
    services: IntegrationServices,
    authority: Authority<'edit'>,
  ) => Promise<IntegrationActionResult>,
): Promise<IntegrationActionResult> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) return NOT_ALLOWED
    const found = await getVenue(organization.id, venue)
    if (!found) return NOT_FOUND
    const signIn = { tenantId: organization.id, userId: user.id, sessionId }
    const { trace } = await personRecord(signIn)
    const scope: VenueScope = {
      pool: getPool(),
      tenantId: organization.id,
      venue: { id: found.id, name: found.name, timezone: found.timezone },
      canManage: canManageIntegration(organization.role),
      trace,
    }
    const result = await run(
      scope,
      services(),
      await placeAuthorityOf({ ...signIn, venueId: found.id, signedInAt }),
    )
    if (result.ok) {
      revalidateVenueScreens(found.id)
      revalidatePath('/settings/integrations')
    }
    return result
  } catch (error) {
    if (error instanceof Error && 'digest' in error) throw error
    logError('integration_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

// --- Settings -> Integrations (the organisation) ---------------------------------------------

/** Saves the systems the organisation uses; one with instances cannot be left out. */
export async function saveSystemsAction(
  input: unknown,
): Promise<IntegrationActionResult | OtherOrganization> {
  const parsed = Systems.safeParse(input)
  if (!parsed.success) return INVALID
  const { organizationId: drawnIn, systems } = parsed.data
  return performOrganisation((scope, _deps, authority) => saveSystems(scope, authority, systems), {
    ...FRESH,
    drawnIn,
  })
}

/** "Add {source}": a new instance with its sealed credentials; queues the connection check. */
export async function addInstanceAction(
  input: unknown,
): Promise<IntegrationActionResult | OtherOrganization> {
  const parsed = NewInstance.safeParse(input)
  if (!parsed.success) return INVALID
  const { organizationId: drawnIn, ...instance } = parsed.data
  return performOrganisation(
    (scope, deps, authority) => addInstance(scope, authority, deps, instance),
    {
      ...FRESH,
      drawnIn,
    },
  )
}

/** Seals and stores the address and API user of an instance, and queues the connection check. */
export async function saveConnectionAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = Connect.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation(
    (scope, deps, authority) => saveConnection(scope, authority, deps, parsed.data),
    FRESH,
  )
}

/** Renames an instance. */
export async function renameInstanceAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = Rename.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation((scope, _deps, authority) =>
    renameInstance(scope, authority, parsed.data),
  )
}

/** Removes an instance; refused while a venue uses it. */
export async function removeInstanceAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = InstanceOnly.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation(
    (scope, _deps, authority) => removeInstance(scope, authority, parsed.data),
    FRESH,
  )
}

/** Queues the connection check of an instance again. */
export async function checkConnectionAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = InstanceOnly.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation((scope, deps, authority) =>
    checkConnection(scope, authority, deps, parsed.data.integrationId),
  )
}

/** Saves the system settings of an instance (the connector checks what its card sent). */
export async function saveInstanceSettingsAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = InstanceSettings.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation((scope, _deps, authority) =>
    saveInstanceSettings(scope, authority, parsed.data),
  )
}

/** Queues a full pull of every venue that uses the instance and that its system can read. */
export async function syncAllAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = InstanceOnly.safeParse(input)
  if (!parsed.success) return INVALID
  return performOrganisation((scope, deps, authority) =>
    syncAll(scope, authority, deps, parsed.data.integrationId),
  )
}

// --- a venue's Menu source -------------------------------------------------------------------

/** Saves the connector's part of this venue's Menu source (the connector checks what its card sent). */
export async function saveVenueSourceAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = VenueSource.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, settings } = parsed.data
  return performVenue(venue, (scope, _deps, authority) =>
    saveVenueSource(scope, authority, { settings }),
  )
}

/** Queues a full pull of this venue. */
export async function syncNowAction(input: unknown): Promise<IntegrationActionResult> {
  const parsed = VenueOnly.safeParse(input)
  if (!parsed.success) return INVALID
  return performVenue(parsed.data.venueId, (scope, deps, authority) =>
    syncNow(scope, authority, deps),
  )
}
