// Who is asking, at one venue of their organisation (#463, D157): the facts `venue-screen-rules.ts`
// decides on, read for the page guard, the admin frame's sidebar, the venues list and the server
// actions behind the menu's screens, so all of them answer alike.
//
// A role at the venue is read through the service read side (`readVenueAccess`), the same check
// every command makes: an owner or admin of the organisation holds every right at every venue, and
// Restro's admin team keeps the reach it has today (it manages roles at any venue, D122 §7). Anyone
// else holds what their one live assignment at the venue holds, and nothing without one.
import { readModules, type VenueScreen } from '@restro/core'
import { holdsStaffRightsOnly, readVenueAccess } from '@restro/core/service'

import { getPool } from './db'
import { reservationsOffered } from './reservations/load'
import { canManageIntegration } from './roles'
import { isOperator } from './staff/service'
import { sharedDeviceOf } from './staff/shared-device'
import { opensVenueScreen, type VenueViewer } from './venue-screen-rules'
import { getVenue } from './venues'

/** The signed-in person, as `requireTenant` gives them. */
export interface VenuePerson {
  readonly tenantId: string
  readonly userId: string
  readonly sessionId: string
  /** `auth_member.role` in the organisation. */
  readonly role: string
}

/** The person `requireTenant` answered with. */
export function venuePersonOf(tenant: {
  readonly organization: { readonly id: string; readonly role: string }
  readonly user: { readonly id: string }
  readonly sessionId: string
}): VenuePerson {
  return {
    tenantId: tenant.organization.id,
    userId: tenant.user.id,
    sessionId: tenant.sessionId,
    role: tenant.organization.role,
  }
}

/** A person with every venue's screens: an owner or admin of the organisation, or Restro's team. */
export async function reachesEveryVenue(person: VenuePerson): Promise<boolean> {
  return canManageIntegration(person.role) || (await isOperator(person.userId))
}

/** A role at the venue, and whether it is Staff's rights or fewer there (D157). */
async function venueRoleOf(
  person: VenuePerson,
  venueId: string,
  everyVenue: boolean,
): Promise<Pick<VenueViewer, 'venueRole' | 'staffOnly'>> {
  if (everyVenue) return { venueRole: true, staffOnly: false }
  const access = await readVenueAccess(getPool(), {
    tenantId: person.tenantId,
    venueId,
    actor: { kind: 'user', userId: person.userId, sessionId: person.sessionId },
  })
  // A refused read (an archived venue, an account that is not the organisation's) is no role.
  if (!access.ok || access.permissions.length === 0) return { venueRole: false, staffOnly: false }
  return { venueRole: true, staffOnly: holdsStaffRightsOnly(access.permissions) }
}

/**
 * Who `person` is at `venue`. `sharedDevice` is whether this session is a shared device of the
 * organisation; `everyVenue` is `reachesEveryVenue(person)`, read once per request by a caller that
 * asks for several venues.
 */
export async function venueViewerOf(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
  sharedDevice: boolean,
  everyVenue: boolean,
): Promise<VenueViewer> {
  const [role, reservations] = await Promise.all([
    venueRoleOf(person, venue.id, everyVenue),
    reservationsOffered({ ...person, venueId: venue.id }),
  ])
  return { sharedDevice, ...role, reservations, modules: readModules(venue.settings) }
}

/** Who `person` is at `venue`, reading for this one venue whether the session is a shared device. */
export async function venueViewerFor(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
): Promise<VenueViewer> {
  const [device, everyVenue] = await Promise.all([
    sharedDeviceOf(person.tenantId, person.sessionId),
    reachesEveryVenue(person),
  ])
  return venueViewerOf(person, venue, device !== null, everyVenue)
}

/**
 * True when the signed-in person opens `screen` of the venue `venueId`: the page guard's own rule,
 * for a server action or read behind that screen (D157: refused, not only hidden). A venue of
 * another organisation, or a made-up id, is false.
 */
export async function mayOpenVenueScreen(
  person: VenuePerson,
  venueId: string,
  screen: VenueScreen,
): Promise<boolean> {
  const venue = await getVenue(person.tenantId, venueId)
  if (venue === null) return false
  return opensVenueScreen(screen, await venueViewerFor(person, venue))
}
