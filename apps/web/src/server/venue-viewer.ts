// Who is asking, at one venue of their organisation (#463, D157): the facts `venue-screen-rules.ts`
// decides on, read for the page guard, the admin frame's sidebar, the venues list and the server
// actions behind the menu's screens, so all of them answer alike.
//
// A role at the venue is read through the service read side (`readVenueAccess`), the same check
// every command makes: an owner or admin of the organisation holds every right at every venue, and
// Restro's admin team keeps the reach it has today (it manages roles at any venue, D122 §7). Anyone
// else holds what their one live assignment at the venue holds, and nothing without one.
import { readModules, type VenueScreen } from '@restro/core'
import {
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  readSongAccess,
  readVenueAccess,
} from '@restro/core/service'

import { getPool } from './db'
import { reservationsOffered } from './reservations/load'
import { canManageIntegration } from './roles'
import { isOperator } from './staff/service'
import { sharedDeviceOf } from './staff/shared-device'
import {
  mayWatchPublisher,
  type OrganizationViewer,
  opensVenueScreen,
  SCREEN_MODULE,
  screenFactsOf,
  type VenueViewer,
} from './venue-screen-rules'
import { getVenue, listVenues } from './venues'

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

/**
 * A role at the venue, whether it is Staff's rights or fewer there (D157), and whether it is the
 * DJ's own rights and nothing beyond (D171, #526). The last says what the role holds and not what
 * the venue has switched on: with song requests off a DJ still opens no other screen (#1243).
 */
async function venueRoleOf(
  person: VenuePerson,
  venueId: string,
  everyVenue: boolean,
): Promise<Pick<VenueViewer, 'venueRole' | 'staffOnly' | 'songsOnly'>> {
  if (everyVenue) return { venueRole: true, staffOnly: false, songsOnly: false }
  const access = await readVenueAccess(getPool(), {
    tenantId: person.tenantId,
    venueId,
    actor: { kind: 'user', userId: person.userId, sessionId: person.sessionId },
  })
  // A refused read (an archived venue, an account that is not the organisation's) is no role.
  if (!access.ok || access.permissions.length === 0) {
    return { venueRole: false, staffOnly: false, songsOnly: false }
  }
  return {
    venueRole: true,
    staffOnly: holdsStaffRightsOnly(access.permissions),
    songsOnly: holdsSongRightsOnly(access.permissions),
  }
}

/**
 * Whether the person holds the song queue at this venue, and nothing beyond the DJ's own rights
 * (D171, #526). Read only where the module is on: a venue without song requests has no booth, so
 * its screen is nobody's.
 */
async function songRightsOf(
  person: VenuePerson,
  venueId: string,
  moduleOn: boolean,
): Promise<Pick<VenueViewer, 'songs' | 'songsOnly'>> {
  if (!moduleOn) return { songs: false, songsOnly: false }
  const read = await readSongAccess(getPool(), {
    tenantId: person.tenantId,
    venueId,
    actor: { kind: 'user', userId: person.userId, sessionId: person.sessionId },
  })
  if (!read.ok) return { songs: false, songsOnly: false }
  return { songs: true, songsOnly: holdsSongRightsOnly(read.access.permissions) }
}

/**
 * The viewer's facts at `venue`. A fact left out of `read` is not asked and comes back false, so
 * such a viewer answers only for the screens that do not use it (`screenFactsOf`).
 */
async function viewerReading(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
  deviceVenueId: string | null,
  everyVenue: boolean,
  read: { readonly reservations: () => boolean | Promise<boolean>; readonly songs: boolean },
): Promise<VenueViewer> {
  const modules = readModules(venue.settings)
  const [role, reservations, songs] = await Promise.all([
    // A shared device is its own venue's and no other's (D122 §7), whoever's account it is. It holds
    // Staff's rights there (core's `resolveGrants`), so it is never a DJ's alone by its role.
    deviceVenueId !== null
      ? { venueRole: deviceVenueId === venue.id, staffOnly: false, songsOnly: false }
      : venueRoleOf(person, venue.id, everyVenue),
    read.reservations(),
    songRightsOf(person, venue.id, read.songs && modules.song_requests),
  ])
  return {
    sharedDevice: deviceVenueId !== null,
    venueRole: role.venueRole,
    staffOnly: role.staffOnly,
    reservations,
    songs: songs.songs,
    songsOnly: role.songsOnly || songs.songsOnly,
    modules,
  }
}

/**
 * Who `person` is at `venue`. `deviceVenueId` is the venue this session is a shared device of, or
 * null for a person's own sign-in; `everyVenue` is `reachesEveryVenue(person)`, read once per
 * request by a caller that asks for several venues, which also reads `reservationsOfferedAt` once
 * for all of them and passes its answer as `offeredReservations` (#467).
 */
export async function venueViewerOf(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
  deviceVenueId: string | null,
  everyVenue: boolean,
  offeredReservations?: ReadonlySet<string>,
): Promise<VenueViewer> {
  return viewerReading(person, venue, deviceVenueId, everyVenue, {
    reservations: () =>
      offeredReservations === undefined
        ? reservationsOffered({ ...person, venueId: venue.id })
        : offeredReservations.has(venue.id),
    songs: true,
  })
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
  return venueViewerOf(person, venue, device?.venueId ?? null, everyVenue)
}

/**
 * True when the signed-in person opens `screen` of `venue`, already loaded: the page guard's own
 * rule (`opensVenueScreen`) for a server action or read behind that screen, some of which an open
 * screen asks again every few seconds. It reads only what the rule uses for that screen
 * (`screenFactsOf`), and nothing where the screen's module is off (#1203, #1243).
 */
export async function opensScreenAt(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
  screen: VenueScreen,
): Promise<boolean> {
  const module = SCREEN_MODULE[screen]
  if (module !== null && !readModules(venue.settings)[module]) return false
  const facts = screenFactsOf(screen)
  const [device, everyVenue] = await Promise.all([
    sharedDeviceOf(person.tenantId, person.sessionId),
    reachesEveryVenue(person),
  ])
  const viewer = await viewerReading(person, venue, device?.venueId ?? null, everyVenue, {
    reservations: () => facts.reservations && reservationsOffered({ ...person, venueId: venue.id }),
    songs: facts.songs,
  })
  return opensVenueScreen(screen, viewer)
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
  return opensScreenAt(person, venue, screen)
}

/**
 * True when the signed-in person sees the venue's publish header on a screen they open
 * (`mayWatchPublisher`), for the small read behind it (#1203). Another organisation's venue and
 * a made-up id are false.
 */
export async function mayWatchPublisherAt(person: VenuePerson, venueId: string): Promise<boolean> {
  const venue = await getVenue(person.tenantId, venueId)
  if (venue === null) return false
  return mayWatchPublisher(await venueViewerFor(person, venue))
}

/** Who `person` is across the organisation, for its Settings (D157). */
export async function organizationViewerFor(person: VenuePerson): Promise<OrganizationViewer> {
  const [device, everyVenue] = await Promise.all([
    sharedDeviceOf(person.tenantId, person.sessionId),
    reachesEveryVenue(person),
  ])
  if (device !== null || everyVenue) {
    return { sharedDevice: device !== null, everyVenue, staffOnlyAt: [] }
  }
  const roles = await Promise.all(
    (await listVenues(person.tenantId)).map((venue) => venueRoleOf(person, venue.id, false)),
  )
  return organizationViewerOf(false, roles)
}

/**
 * The organisation-wide viewer from what each venue's viewer already says: for the admin frame,
 * which reads every venue for its sidebar anyway.
 */
export function organizationViewerOf(
  everyVenue: boolean,
  atVenues: readonly Pick<VenueViewer, 'venueRole' | 'staffOnly'>[],
): OrganizationViewer {
  return {
    sharedDevice: false,
    everyVenue,
    staffOnlyAt: atVenues.filter((role) => role.venueRole).map((role) => role.staffOnly),
  }
}
