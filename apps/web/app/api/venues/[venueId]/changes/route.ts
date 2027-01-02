// GET /api/venues/[venueId]/changes?of=tonight|reservations|alerts (&day= with reservations)
// (#1203): the mark of what a staff screen reads, asked at the screen's pace instead of reading the
// whole page. It answers `{ mark }` and nothing of the venue's rows. Who may ask: a signed-in
// person who opens that screen of the venue, by the permission each opens with; alerts is a section
// of its Settings, listed only for who may change the alerts. Another organisation's venue, a made-up id and a screen the person
// does not open all answer 404.
import { idSchema, type VenueScreen } from '@restro/core'
import type { MarkScreen } from '@restro/core/service'
import { z } from 'zod'

import { type Refusal, route } from '@/server/action'
import { screenMark } from '@/server/screen-mark'
import { holdsOrIsTeam, screenViewerAt, venuePersonOf } from '@/server/venue-viewer'

/** The venue screen each mark is of. */
const SCREEN_OF: Readonly<Record<MarkScreen, VenueScreen>> = {
  tonight: 'tonight',
  reservations: 'reservations',
  alerts: 'ordering-settings',
}

const venueId = idSchema('vn')
const Changes = z.discriminatedUnion('of', [
  z.object({ venueId, of: z.literal('tonight') }),
  z.object({ venueId, of: z.literal('reservations'), day: z.iso.date() }),
  z.object({ venueId, of: z.literal('alerts') }),
])

const NO_STORE = { 'Cache-Control': 'private, no-store' }

function refused(why: readonly Refusal[]): Response {
  if (why.includes('failed')) {
    return new Response('Unavailable', { status: 500, headers: NO_STORE })
  }
  if (why.includes('not_signed_in')) {
    return new Response('Not signed in', { status: 401, headers: NO_STORE })
  }
  return new Response('Not found', { status: 404, headers: NO_STORE })
}

export const GET = route(
  {
    permission: 'tonight.see',
    // The other two that open Tonight, the two that open Reservations, and the one of the Settings:
    // which of them it takes is by the screen asked about, below.
    alternative: ['records.night', 'records.log', 'bookings.see', 'guests.see', 'venue.see'],
    read: (request, params: { venueId: string }) => ({
      ...Object.fromEntries(new URL(request.url).searchParams),
      venueId: params.venueId,
    }),
    input: Changes,
    venue: (input) => input.venueId,
    refused,
    event: 'screen_mark_failed',
  },
  async ({ input, person: signedIn, venue }) => {
    const person = venuePersonOf(signedIn)
    if (venue === null) return refused(['venue_missing'])
    const viewer = await screenViewerAt(person, venue, SCREEN_OF[input.of])
    if (viewer === null) return refused(['not_allowed'])
    if (input.of === 'alerts') {
      // However old the sign-in: a change there asks for the password, the list doesn't.
      const listed = await Promise.all([
        holdsOrIsTeam(person, venue.id, 'venue.alerts'),
        holdsOrIsTeam(person, venue.id, 'venue.telegram'),
      ])
      if (!listed.includes(true)) return refused(['not_allowed'])
    }
    const mark = await screenMark({
      tenantId: person.tenantId,
      venue,
      screen: input.of,
      viewer,
      day: input.of === 'reservations' ? input.day : undefined,
    })
    return Response.json({ mark }, { headers: NO_STORE })
  },
)
