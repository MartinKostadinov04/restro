// Who is asking, at one venue of their organisation (#463, D157): the facts `venue-screen-rules.ts`
// decides on, read for the page guard, the admin frame's sidebar, the venues list and the server
// actions behind the menu's screens, so all of them answer alike.
//
// Everything here answers from the one reading of the sign-in's roles this request made
// (`factsOfSignIn`): an owner or admin of the organisation opens every venue's screens, and so does
// Restro's team (D211). Anyone else opens what their roles at the venue hold (`venueRoleIn`), and
// nothing without one. A write is checked again by its own command.
import { readModules, type VenueKey, type VenueScreen } from '@restro/core'
import { type ActorFacts, holdsAtVenue, readSongAccess, venueRoleIn } from '@restro/core/service'

import { getPool } from './db'
import { reservationsOffered } from './reservations/load'
import { canManageIntegration } from './roles'
import { isRestroTeam, signedInActor } from './staff/acting'
import { factsOfSignIn, tabletOfSignIn } from './staff/facts'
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
  /** What they are for the whole organisation (`organizationRoleIn`): owner, admin or member. */
  readonly role: string
  /** What this request read of the sign-in; read here when left out (`factsOfSignIn`). */
  readonly facts?: ActorFacts | undefined
}

/** The person `requireTenant` answered with. */
export function venuePersonOf(tenant: {
  readonly organization: { readonly id: string; readonly role: string }
  readonly user: { readonly id: string }
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): VenuePerson {
  return {
    tenantId: tenant.organization.id,
    userId: tenant.user.id,
    sessionId: tenant.sessionId,
    role: tenant.organization.role,
    facts: tenant.facts,
  }
}

/** A person with every venue's screens: an owner or admin of the organisation, or Restro's team. */
export async function reachesEveryVenue(person: VenuePerson): Promise<boolean> {
  return canManageIntegration(person.role) || (await isRestroTeam(person))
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
  return venueRoleIn(await factsOfSignIn(person), venueId)
}

/** Whether the person has a role at this venue (`VenueViewer.venueRole`), as a person of their own. */
export async function holdsRoleAt(person: VenuePerson, venueId: string): Promise<boolean> {
  return (await venueRoleOf(person, venueId, await reachesEveryVenue(person))).venueRole
}

/**
 * Whether the person holds the song queue at this venue (D171, #526). Read only where the module
 * is on: a venue without song requests has no booth, so its screen is nobody's.
 */
async function songsOf(person: VenuePerson, venueId: string, moduleOn: boolean): Promise<boolean> {
  if (!moduleOn) return false
  const read = await readSongAccess(getPool(), {
    tenantId: person.tenantId,
    venueId,
    actor: await signedInActor(person),
    facts: person.facts,
  })
  return read.ok
}

/** The person holds `key` at the venue by a role there, or is of Restro's team (D211). */
export async function holdsOrIsTeam(
  person: VenuePerson,
  venueId: string,
  key: VenueKey,
): Promise<boolean> {
  return (await isRestroTeam(person)) || holdsAtVenue(await factsOfSignIn(person), venueId, key)
}

/** True when the role of the shared tablet this sign-in is holds `key`, with nobody named. */
async function tabletHolds(person: VenuePerson, key: VenueKey): Promise<boolean> {
  return (await factsOfSignIn(person)).tablet?.keys.includes(key) === true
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
  const [role, menu, design, tables, tonight, reservations, songs] = await Promise.all([
    // A shared device is its own venue's and no other's (D122 §7), whoever's account it is. What it
    // opens there is its own role's, a screen at a time.
    deviceVenueId !== null
      ? { venueRole: deviceVenueId === venue.id, staffOnly: false, songsOnly: false }
      : venueRoleOf(person, venue.id, everyVenue),
    deviceVenueId === null && holdsOrIsTeam(person, venue.id, 'menu.see'),
    deviceVenueId === null && holdsOrIsTeam(person, venue.id, 'design.see'),
    deviceVenueId === null && holdsOrIsTeam(person, venue.id, 'tables.see'),
    deviceVenueId === null
      ? holdsOrIsTeam(person, venue.id, 'tonight.see')
      : deviceVenueId === venue.id && tabletHolds(person, 'tonight.see'),
    read.reservations(),
    songsOf(person, venue.id, read.songs && modules.song_requests),
  ])
  return {
    sharedDevice: deviceVenueId !== null,
    ...role,
    menu,
    design: menu && design,
    tables,
    tonight,
    reservations,
    songs,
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
    tabletOfSignIn(person),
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
  return (await screenViewerAt(person, venue, screen)) !== null
}

/**
 * `opensScreenAt` with what it read: the viewer's facts for that screen, or null where the person
 * does not open it.
 */
export async function screenViewerAt(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
  screen: VenueScreen,
): Promise<VenueViewer | null> {
  const module = SCREEN_MODULE[screen]
  if (module !== null && !readModules(venue.settings)[module]) return null
  const facts = screenFactsOf(screen)
  const [device, everyVenue] = await Promise.all([
    tabletOfSignIn(person),
    reachesEveryVenue(person),
  ])
  const viewer = await viewerReading(person, venue, device?.venueId ?? null, everyVenue, {
    reservations: () => facts.reservations && reservationsOffered({ ...person, venueId: venue.id }),
    songs: facts.songs,
  })
  return opensVenueScreen(screen, viewer) ? viewer : null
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
 * True when the signed-in person marks items sold out from the Studio of `venue`: they hold
 * `menu.item_sold_out` there and open the Studio. The command checks the permission again.
 */
export async function marksSoldOutInStudio(
  person: VenuePerson,
  venue: { readonly id: string; readonly settings?: unknown },
): Promise<boolean> {
  return (
    (await holdsOrIsTeam(person, venue.id, 'menu.item_sold_out')) &&
    opensScreenAt(person, venue, 'studio')
  )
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
    tabletOfSignIn(person),
    reachesEveryVenue(person),
  ])
  if (device !== null || everyVenue) {
    return { sharedDevice: device !== null, everyVenue, serviceOnlyAt: [] }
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
  atVenues: readonly Pick<VenueViewer, 'venueRole' | 'staffOnly' | 'songsOnly'>[],
): OrganizationViewer {
  return {
    sharedDevice: false,
    everyVenue,
    serviceOnlyAt: atVenues
      .filter((role) => role.venueRole)
      .map((role) => role.staffOnly || role.songsOnly),
  }
}
