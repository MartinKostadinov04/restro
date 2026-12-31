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

import { getPool } from '@/server/db'
import { logError } from '@/server/log'
import { publishReadsOf } from '@/server/publish/access'
import { loadPublisherState } from '@/server/publish/publisher-state'
import { getAccess } from '@/server/session'
import { mayWatchPublisherAt, venuePersonOf } from '@/server/venue-viewer'

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ venueId: string }> },
): Promise<Response> {
  const access = await getAccess()
  const organization = access?.organization
  if (access === null || organization == null) {
    return new Response('Not signed in', { status: 401, headers: NO_STORE })
  }
  const parsedId = idSchema('vn').safeParse((await params).venueId)
  if (!parsedId.success) return new Response('Not found', { status: 404, headers: NO_STORE })

  try {
    const person = venuePersonOf({ ...access, organization })
    if (!(await mayWatchPublisherAt(person, parsedId.data))) {
      return new Response('Not found', { status: 404, headers: NO_STORE })
    }
    // The proof the read itself takes; a person the header is drawn for holds it.
    const reads = await publishReadsOf({ ...person, venueId: parsedId.data })
    if (reads.state === null) return new Response('Not found', { status: 404, headers: NO_STORE })
    const state = await loadPublisherState(getPool(), reads.state)
    return Response.json(state, { headers: NO_STORE })
  } catch (error) {
    logError('publisher_state_failed', error)
    return new Response('Could not read the publisher', { status: 500, headers: NO_STORE })
  }
}
