// Where `/` opens (D158): inside the venue. Staff-only sign-ins and shared devices keep their own
// landing (D141) and are never decided here; everyone else opens the one venue they can open, or
// the one they used last (`restro_last_venue`) while they still can.
import { cookies } from 'next/headers'

import { chooseOpeningVenue, LAST_VENUE_COOKIE } from '@/lib/last-venue'

import { getPool } from './db'
import { onSharedDevice } from './staff/shared-device'
import { staffLanding } from './tonight/landing'
import { venueScreensOf } from './venue-screen-rules'
import { reachesEveryVenue, type VenuePerson, venueViewerOf } from './venue-viewer'
import { getVenue, listVenueCards } from './venues'
import type { VenueCard } from './venues-result'

/**
 * The organisation's venue cards this person opens a screen of (D157): every one for an owner, an
 * admin or Restro's team, else the venues where they hold a role. A card for any other would open
 * the 404 of no venue, or tell a DJ that song requests are off there (#1265).
 */
export async function openableVenueCards(person: VenuePerson): Promise<VenueCard[]> {
  const cards = await listVenueCards(getPool(), person.tenantId)
  if (await reachesEveryVenue(person)) return cards
  const opens = await Promise.all(
    cards.map(async (card) => {
      const venue = await getVenue(person.tenantId, card.id)
      if (venue === null) return false
      return venueScreensOf(await venueViewerOf(person, venue, null, false)).length > 0
    }),
  )
  return cards.filter((_, index) => opens[index])
}

/** The venue id `/` opens for this person, or null for the venues list (which keeps D141's landing). */
export async function openingVenueFor(person: VenuePerson): Promise<string | null> {
  if (await onSharedDevice({ tenantId: person.tenantId, sessionId: person.sessionId })) return null
  const staff = await staffLanding({
    tenantId: person.tenantId,
    role: person.role,
    userId: person.userId,
    sessionId: person.sessionId,
  })
  if (staff !== null) return null
  const cards = await openableVenueCards(person)
  return chooseOpeningVenue(
    cards.map((card) => card.id),
    (await cookies()).get(LAST_VENUE_COOKIE)?.value,
  )
}
