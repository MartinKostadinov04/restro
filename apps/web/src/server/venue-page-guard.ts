// The guard every page of a venue calls first (#460): the session and its organisation, the venue
// (another organisation's and a made-up id are the same 404, as row-level security hides the row),
// then who this is (a shared device, a staff-only sign-in, the rights a screen needs, the venue's
// modules) and `venueScreenAnswer`'s word on the screen. A layout is never the guard (lane 6 step
// 0, S2): it does not re-render between its pages, so each page asks here itself. No `loading.tsx`
// above a venue's page: it would stream a 200 before this can answer 404.
import { readModules, type VenueScreen, venuePath } from '@restro/core'
import { notFound, redirect } from 'next/navigation'

import {
  NO_SETTINGS_RIGHTS,
  type SettingsOffer,
  type SettingsVenueScreen,
  screenAddressRedirect,
  type VenueQuery,
} from '@/components/admin/workspace-tab-defs'

import { reservationsOffered } from './reservations/load'
import { requireTenant } from './session'
import { sharedDeviceOf } from './staff/shared-device'
import { staffLandingVenue } from './tonight/landing'
import { type VenueViewer, venueScreenAnswer } from './venue-screen-rules'
import { getVenue } from './venues'

type Tenant = Awaited<ReturnType<typeof requireTenant>>

/** What an open screen of a venue is drawn for. */
export interface VenuePageContext {
  readonly organization: Tenant['organization']
  readonly user: Tenant['user']
  readonly sessionId: string
  readonly venue: NonNullable<Awaited<ReturnType<typeof getVenue>>>
  readonly viewer: VenueViewer
}

/** Who is asking, at one venue of their organisation. */
async function venueViewerOf(
  tenant: Tenant,
  venue: NonNullable<Awaited<ReturnType<typeof getVenue>>>,
): Promise<VenueViewer> {
  const venueId = venue.id
  const scope = {
    tenantId: tenant.organization.id,
    userId: tenant.user.id,
    sessionId: tenant.sessionId,
  }
  const [device, landing, reservations] = await Promise.all([
    sharedDeviceOf(tenant.organization.id, tenant.sessionId),
    staffLandingVenue({ ...scope, role: tenant.organization.role }),
    reservationsOffered({ ...scope, venueId }),
  ])
  return {
    sharedDevice: device !== null,
    staffOnly: device === null && landing !== null,
    reservations,
    modules: readModules(venue.settings),
  }
}

/**
 * Opens `screen` of the venue `venueId` for the signed-in person, or answers for it: a 404 when the
 * venue is not their organisation's (or an off module's screen), a redirect to the screen they are
 * sent to instead. Every venue page calls it before reading anything else.
 */
export async function venuePageGuard(
  venueId: string,
  screen: VenueScreen,
): Promise<VenuePageContext> {
  const tenant = await requireTenant()
  const venue = await getVenue(tenant.organization.id, venueId)
  if (!venue) notFound()
  const viewer = await venueViewerOf(tenant, venue)
  const answer = venueScreenAnswer(screen, viewer)
  if (answer.kind === 'not-found') notFound()
  if (answer.kind === 'redirect') redirect(venuePath(venue.id, answer.to))
  return {
    organization: tenant.organization,
    user: tenant.user,
    sessionId: tenant.sessionId,
    venue,
    viewer,
  }
}

/** What a screen that is not a Settings needs to resolve its address: nothing. */
const NO_SETTINGS_OFFER: SettingsOffer = { hasTill: false, rights: NO_SETTINGS_RIGHTS }

/**
 * Sends the request on to the one address it means (C1, C9: another screen's parameters left
 * behind, a Settings section resolved to its module's Settings), or does nothing when it is that
 * address already. A Settings screen must pass what the person is offered there.
 */
export function keepScreenAddress(
  context: VenuePageContext,
  screen: SettingsVenueScreen,
  query: VenueQuery,
  offer: SettingsOffer,
): void
export function keepScreenAddress(
  context: VenuePageContext,
  screen: Exclude<VenueScreen, SettingsVenueScreen>,
  query: VenueQuery,
): void
export function keepScreenAddress(
  context: VenuePageContext,
  screen: VenueScreen,
  query: VenueQuery,
  offer: SettingsOffer = NO_SETTINGS_OFFER,
): void {
  const target = screenAddressRedirect(context.venue.id, screen, query, offer)
  if (target !== null) redirect(target)
}
