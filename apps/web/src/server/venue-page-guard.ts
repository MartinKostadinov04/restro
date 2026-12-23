// The guard every page of a venue calls first (#460): the session and its organisation, the venue
// (another organisation's and a made-up id are the same 404, as row-level security hides the row),
// then who this is (`venueViewerOf`: a shared device, a role at this venue and whether it is
// staff-only, the rights a screen needs, the venue's modules) and `venueScreenAnswer`'s word on the
// screen. A layout is never the guard (lane 6 step 0, S2): it does not re-render between its pages,
// so each page asks here itself. No `loading.tsx` above a venue's page: it would stream a 200
// before this can answer 404. The server actions behind a screen ask `mayOpenVenueScreen`, the
// same rule (D157: refused, not only hidden).
import { songsOffPath, type VenueScreen, venuePath } from '@restro/core'
import { notFound, redirect } from 'next/navigation'
import { cache } from 'react'

import {
  NO_SETTINGS_RIGHTS,
  type SettingsOffer,
  type SettingsVenueScreen,
  screenAddressRedirect,
  type VenueQuery,
} from '@/components/admin/workspace-tab-defs'

import { requireTenant } from './session'
import { sharedDeviceOf } from './staff/shared-device'
import { staffLandingVenue } from './tonight/landing'
import {
  nothingToOpenWords,
  opensNothingAt,
  opensOrganizationSettings,
  type VenueViewer,
  venueScreenAnswer,
} from './venue-screen-rules'
import { organizationViewerFor, venuePersonOf, venueViewerFor } from './venue-viewer'
import { getVenue } from './venues'

type Tenant = Awaited<ReturnType<typeof requireTenant>>

/** What an open screen of a venue is drawn for. */
export interface VenuePageContext {
  readonly organization: Tenant['organization']
  readonly user: Tenant['user']
  readonly sessionId: string
  /** A sign-in of Restro's team (D211), never one on a shared device. */
  readonly restroTeam: boolean
  readonly venue: NonNullable<Awaited<ReturnType<typeof getVenue>>>
  readonly viewer: VenueViewer
}

/**
 * Opens `screen` of the venue `venueId` for the signed-in person, or answers for it: a 404 when the
 * venue is not their organisation's (or an off module's screen), a redirect to the screen they are
 * sent to instead, or to the page that says there is nothing to open here (#1265, #1305). Every
 * venue page calls it before reading anything else.
 */
export async function venuePageGuard(
  venueId: string,
  screen: VenueScreen,
): Promise<VenuePageContext> {
  const tenant = await requireTenant()
  const venue = await getVenue(tenant.organization.id, venueId)
  if (!venue) notFound()
  const viewer = await venueViewerFor(venuePersonOf(tenant), venue)
  const answer = venueScreenAnswer(screen, viewer)
  if (answer.kind === 'not-found') notFound()
  if (answer.kind === 'nothing-to-open') redirect(songsOffPath(venue.id))
  if (answer.kind === 'redirect') redirect(venuePath(venue.id, answer.to))
  return {
    organization: tenant.organization,
    user: tenant.user,
    sessionId: tenant.sessionId,
    restroTeam: tenant.restroTeam,
    venue,
    viewer,
  }
}

/**
 * The guard of the page that says there is nothing to open at this venue (`songsOffPath`, #1265,
 * #1305), and which words it says. It answers exactly the sign-ins `venuePageGuard` sends there
 * (`opensNothingAt`). Another organisation's venue and a made-up id are the same 404 as everywhere;
 * anyone else, and these once a screen opens, goes to the venue's own address, which answers them as
 * it always does. Read once for the page and its title.
 */
export const nothingToOpenGuard = cache(async (venueId: string) => {
  const tenant = await requireTenant()
  const venue = await getVenue(tenant.organization.id, venueId)
  if (!venue) notFound()
  const viewer = await venueViewerFor(venuePersonOf(tenant), venue)
  if (!opensNothingAt(viewer)) redirect(venuePath(venue.id))
  return { venueId: venue.id, words: nothingToOpenWords(viewer) }
})

/**
 * The guard every page of the organisation's Settings calls first (D157: "every Settings refuses" a
 * staff-only sign-in; a DJ-only one too, #1254). Answers the session when the person opens them. A
 * shared device is sent to its own venue (#467: it has no sidebar, so a page that only said what it
 * takes would leave Back as the way out), and a staff-only or DJ-only sign-in to the venue it works
 * at; either address opens that venue's first screen. With no single such venue, and for a member
 * with no role at any venue, the 404 of no venue. A layout is never the guard, so each Settings
 * page asks here itself.
 */
export async function organizationSettingsGuard(): Promise<Tenant> {
  const tenant = await requireTenant()
  const person = venuePersonOf(tenant)
  const viewer = await organizationViewerFor(person)
  if (opensOrganizationSettings(viewer)) return tenant
  if (viewer.sharedDevice) {
    const device = await sharedDeviceOf(tenant.organization.id, tenant.sessionId)
    if (device !== null) redirect(venuePath(device.venueId))
    notFound()
  }
  const home = viewer.serviceOnlyAt.length > 0 ? await staffLandingVenue(person) : null
  if (home === null) notFound()
  redirect(venuePath(home))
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
