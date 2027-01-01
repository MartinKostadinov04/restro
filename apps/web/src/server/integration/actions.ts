'use server'

// The server actions of Settings -> Integrations and of a venue's Menu source card (adjustments I1
// and I2): thin wrappers made with `action()`, which checks the input with Zod and that the person,
// in their own organisation and never the request's, holds the one permission the action names
// (`pos.*`, `venue_pos.*`); they call service.ts. After a write the pages that show it are
// revalidated, so the client gets the fresh page in the same round trip.
//
// The password: it arrives in `addInstanceAction`'s and `saveConnectionAction`'s input, is handed
// to the service to be sealed, and goes no further. It is never logged (errors are logged through
// `logError`, which prints an error's class and message, and nothing here puts input in a
// message), never returned, and never stored in the clear.
import { idSchema } from '@restro/core'
import type { Authority } from '@restro/core/apply'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { action, type Person, type Refusal } from '@/server/action'
import { revalidateAllVenueScreens, revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import {
  DrawnOrganizationId,
  OTHER_ORGANIZATION,
  type OtherOrganization,
} from '../drawn-organization'
import { serverEnv } from '../env'
import { enqueueJobIn } from '../jobs'
import { organizationAuthorityOf, placeAuthorityOf } from '../menu-authority'
import { personRecord } from '../restro-record'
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
const FAILED: IntegrationActionResult = { ok: false, error: 'failed' }

/** What stands between a person and a change here, as the cards word it. */
function refused(why: readonly Refusal[]): IntegrationActionResult {
  if (why.includes('failed')) return FAILED
  if (why.includes('invalid')) return INVALID
  // An instance of another organisation is none of this one's.
  if (why.includes('other_organization')) return NOT_FOUND
  const permitted = !why.includes('not_allowed') && !why.includes('own_sign_in_required')
  if (permitted && why.includes('sign_in_again')) return { ok: false, error: 'sign_in_again' }
  if (permitted && why.includes('venue_missing')) return NOT_FOUND
  return { ok: false, error: 'not_allowed' }
}

/** For a change of the organisation that names no instance, drawn in one organisation. */
const refusedHere = (why: readonly Refusal[]): IntegrationActionResult | OtherOrganization =>
  why.includes('other_organization') ? OTHER_ORGANIZATION : refused(why)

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

/** Runs one organisation-wide action for somebody the door has let through. */
async function performOrganisation(
  { organization, user, sessionId, signedInAt }: Person,
  run: OrganisationRun,
): Promise<IntegrationActionResult> {
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const { trace } = await personRecord(signIn)
  const scope: IntegrationScope = {
    pool: getPool(),
    tenantId: organization.id,
    // The door asked the action's permission; core asks it again where it writes.
    canManage: true,
    trace,
  }
  const result = await run(
    scope,
    services(),
    await organizationAuthorityOf({ ...signIn, signedInAt }),
  )
  if (result.ok) revalidateOrganisation()
  return result
}

/** Runs one action for a venue of the signed-in person's organisation. */
async function performVenue(
  { organization, user, sessionId, signedInAt }: Person,
  venue: string,
  run: (
    scope: VenueScope,
    services: IntegrationServices,
    authority: Authority<'edit'>,
  ) => Promise<IntegrationActionResult>,
): Promise<IntegrationActionResult> {
  const found = await getVenue(organization.id, venue)
  if (!found) return NOT_FOUND
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const { trace } = await personRecord(signIn)
  const scope: VenueScope = {
    pool: getPool(),
    tenantId: organization.id,
    venue: { id: found.id, name: found.name, timezone: found.timezone },
    canManage: true,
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
}

// --- Settings -> Integrations (the organisation) ---------------------------------------------

/** Saves the systems the organisation uses; one with instances cannot be left out. */
export const saveSystemsAction = action(
  {
    permission: 'pos.connect',
    input: Systems,
    organization: (input) => input.organizationId,
    refused: refusedHere,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, _deps, authority) =>
      saveSystems(scope, authority, input.systems),
    ),
)

/** "Add {source}": a new instance with its sealed credentials; queues the connection check. */
export const addInstanceAction = action(
  {
    permission: 'pos.connect',
    input: NewInstance,
    organization: (input) => input.organizationId,
    refused: refusedHere,
    event: 'integration_action_failed',
  },
  async ({ input: { organizationId: _, ...instance }, person }) =>
    performOrganisation(person, (scope, deps, authority) =>
      addInstance(scope, authority, deps, instance),
    ),
)

/** Seals and stores the address and API user of an instance, and queues the connection check. */
export const saveConnectionAction = action(
  {
    permission: 'pos.connect',
    input: Connect,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, deps, authority) =>
      saveConnection(scope, authority, deps, input),
    ),
)

/** Renames an instance. */
export const renameInstanceAction = action(
  {
    permission: 'pos.edit',
    input: Rename,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, _deps, authority) =>
      renameInstance(scope, authority, input),
    ),
)

/** Removes an instance; refused while a venue uses it. */
export const removeInstanceAction = action(
  {
    permission: 'pos.remove',
    input: InstanceOnly,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, _deps, authority) =>
      removeInstance(scope, authority, input),
    ),
)

/** Queues the connection check of an instance again. */
export const checkConnectionAction = action(
  {
    permission: 'pos.edit',
    input: InstanceOnly,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, deps, authority) =>
      checkConnection(scope, authority, deps, input.integrationId),
    ),
)

/** Saves the system settings of an instance (the connector checks what its card sent). */
export const saveInstanceSettingsAction = action(
  {
    permission: 'pos.edit',
    input: InstanceSettings,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, _deps, authority) =>
      saveInstanceSettings(scope, authority, input),
    ),
)

/** Queues a full pull of every venue that uses the instance and that its system can read. */
export const syncAllAction = action(
  {
    permission: 'pos.sync_all',
    input: InstanceOnly,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performOrganisation(person, (scope, deps, authority) =>
      syncAll(scope, authority, deps, input.integrationId),
    ),
)

// --- a venue's Menu source -------------------------------------------------------------------

/** Saves the connector's part of this venue's Menu source (the connector checks what its card sent). */
export const saveVenueSourceAction = action(
  {
    permission: 'venue_pos.rules',
    input: VenueSource,
    venue: (input) => input.venueId,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input: { venueId: venue, settings }, person }) =>
    performVenue(person, venue, (scope, _deps, authority) =>
      saveVenueSource(scope, authority, { settings }),
    ),
)

/** Queues a full pull of this venue. */
export const syncNowAction = action(
  {
    permission: 'venue_pos.now',
    input: VenueOnly,
    venue: (input) => input.venueId,
    refused: refused,
    event: 'integration_action_failed',
  },
  async ({ input, person }) =>
    performVenue(person, input.venueId, (scope, deps, authority) =>
      syncNow(scope, authority, deps),
    ),
)
