// Where `/` opens (D158): inside the venue. Staff-only sign-ins and shared devices keep their own
// landing (D141) and are never decided here; everyone else opens the one venue they can open, or
// the one they used last (`restro_last_venue`) while they still can.
import { cookies } from 'next/headers'

import { chooseOpeningVenue, LAST_VENUE_COOKIE } from '@/lib/last-venue'

import { getPool } from './db'
import { tabletOfSignIn } from './staff/facts'
import { staffLanding } from './tonight/landing'
import { venueScreensOf } from './venue-screen-rules'
import { reachesEveryVenue, type VenuePerson, venueViewerOf } from './venue-viewer'
import { getVenue, listVenueCards } from './venues'
import type { VenueCard } from './venues-result'

/**
 * Why the venues list is empty (#1305): the organisation has no venue; the person has a role at
 * one or more but opens a screen of none; or they have a role at none.
 */
export type EmptyVenueList = 'no-venue' | 'nothing-opens' | 'no-access'

/**
 * The organisation's venue cards this person opens a screen of (D157): every one for an owner, an
 * admin or Restro's team, else the venues where they hold a role that opens one. A card for any
 * other would open the 404 of no venue, or say there is nothing to open there (#1265, #1305).
 * `empty` says why there is none, and is null where there is a card.
 */
export async function venueListFor(
  person: VenuePerson,
): Promise<{ cards: VenueCard[]; empty: EmptyVenueList | null }> {
  // A shared tablet has no list of venues, whoever's account it is on: it is its own venue's alone.
  if ((await tabletOfSignIn(person)) !== null) return { cards: [], empty: 'no-access' }
  const all = await listVenueCards(getPool(), person.tenantId)
  if (await reachesEveryVenue(person)) {
    return { cards: all, empty: all.length === 0 ? 'no-venue' : null }
  }
  const viewers = await Promise.all(
    all.map(async (card) => {
      const venue = await getVenue(person.tenantId, card.id)
      return venue === null ? null : venueViewerOf(person, venue, null, false)
    }),
  )
  const cards = all.filter((_, index) => {
    const viewer = viewers[index]
    return viewer != null && venueScreensOf(viewer).length > 0
  })
  if (cards.length > 0) return { cards, empty: null }
  if (all.length === 0) return { cards, empty: 'no-venue' }
  const role = viewers.some((viewer) => viewer?.venueRole === true)
  return { cards, empty: role ? 'nothing-opens' : 'no-access' }
}

/** The venue id `/` opens for this person, or null for the venues list (which keeps D141's landing). */
export async function openingVenueFor(person: VenuePerson): Promise<string | null> {
  if ((await tabletOfSignIn(person)) !== null) return null
  const staff = await staffLanding(person)
  if (staff !== null) return null
  const { cards } = await venueListFor(person)
  return chooseOpeningVenue(
    cards.map((card) => card.id),
    (await cookies()).get(LAST_VENUE_COOKIE)?.value,
  )
}
