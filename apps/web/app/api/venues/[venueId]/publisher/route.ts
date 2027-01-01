// GET /api/venues/<vn_ id>/publisher: the publisher's small state (`{ lastRun, busy }`, the same
// two values the page's header hands its publisher) for an open venue screen that is waiting for a
// publish (#1203). The screen asks this instead of reloading the whole page, and refreshes the
// page only when the answer says something changed. The tenant is the signed-in person's
// organisation, never the request's. It answers the people the venue's publish header is drawn for
// (`mayWatchPublisher`, the rule the venue frame draws it by: owners, admins, Restro's team and a
// role here above Staff's, and a staff-only sign-in on Reservations): a venue of another
// organisation, a made-up id, a shared device and a person who has only Tonight or the song queue
// all answer 404; nobody signed in answers 401 (the tab then refreshes once and the page sends them
// to sign in). Nothing but the run's id, state, version and refusal code and the busy word leaves,
// all of which the page already sent that person. Never cached.
import { idSchema } from '@restro/core'
import { z } from 'zod'

import { type Refusal, route } from '@/server/action'
import { getPool } from '@/server/db'
import { loadPublisherState } from '@/server/publish/publisher-state'
import { mayWatchPublisherAt, venuePersonOf } from '@/server/venue-viewer'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

function refused(why: readonly Refusal[]): Response {
  if (why.includes('failed')) {
    return new Response('Could not read the publisher', { status: 500, headers: NO_STORE })
  }
  if (why.includes('not_signed_in')) {
    return new Response('Not signed in', { status: 401, headers: NO_STORE })
  }
  return new Response('Not found', { status: 404, headers: NO_STORE })
}

export const GET = route(
  {
    permission: 'publish.see',
    // Reservations draws the same header, for whoever opens it.
    alternative: 'bookings.see',
    read: (_request, { venueId }: { venueId: string }) => ({ venueId }),
    input: z.object({ venueId: idSchema('vn') }),
    venue: (input) => input.venueId,
    refused,
    event: 'publisher_state_failed',
  },
  async ({ input: { venueId }, can, person }) => {
    if (!(await mayWatchPublisherAt(venuePersonOf(person), venueId))) {
      return refused(['not_allowed'])
    }
    return Response.json(await loadPublisherState(getPool(), can), { headers: NO_STORE })
  },
)
