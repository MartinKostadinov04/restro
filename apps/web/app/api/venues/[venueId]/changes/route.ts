// GET /api/venues/[venueId]/changes?of=tonight|reservations|alerts (&day= with reservations)
// (#1203): the mark of what a staff screen reads, asked at the screen's pace instead of reading the
// whole page. It answers `{ mark }` and nothing of the venue's rows. Who may ask: a signed-in
// person who opens that screen of the venue; alerts is a section of its Settings, listed only for
// who may change the alerts. Another organisation's venue, a made-up id and a screen the person
// does not open all answer 404.
import { idSchema, type VenueScreen } from '@restro/core'
import type { MarkScreen } from '@restro/core/service'
import { z } from 'zod'

import { logError } from '@/server/log'
import { screenMark } from '@/server/screen-mark'
import { getAccess } from '@/server/session'
import { loadSettingsAccess } from '@/server/settings/access'
import { screenViewerAt, venuePersonOf } from '@/server/venue-viewer'
import { getVenue } from '@/server/venues'

/** The venue screen each mark is of. */
const SCREEN_OF: Readonly<Record<MarkScreen, VenueScreen>> = {
  tonight: 'tonight',
  reservations: 'reservations',
  alerts: 'ordering-settings',
}

const QuerySchema = z.discriminatedUnion('of', [
  z.object({ of: z.literal('tonight') }),
  z.object({ of: z.literal('reservations'), day: z.iso.date() }),
  z.object({ of: z.literal('alerts') }),
])

const NO_STORE = { 'Cache-Control': 'private, no-store' }

export async function GET(request: Request, { params }: { params: Promise<{ venueId: string }> }) {
  const access = await getAccess()
  const organization = access?.organization
  if (access === null || organization == null) {
    return new Response('Not signed in', { status: 401, headers: NO_STORE })
  }
  const parsedId = idSchema('vn').safeParse((await params).venueId)
  const query = QuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!parsedId.success || !query.success) {
    return new Response('Not found', { status: 404, headers: NO_STORE })
  }
  try {
    const person = venuePersonOf({ organization, user: access.user, sessionId: access.sessionId })
    const venue = await getVenue(person.tenantId, parsedId.data)
    const screen = SCREEN_OF[query.data.of]
    const viewer = venue === null ? null : await screenViewerAt(person, venue, screen)
    if (venue === null || viewer === null) {
      return new Response('Not found', { status: 404, headers: NO_STORE })
    }
    if (query.data.of === 'alerts') {
      const { held } = await loadSettingsAccess({ ...person, venueId: venue.id })
      if (!held.includes('settings.alerts')) {
        return new Response('Not found', { status: 404, headers: NO_STORE })
      }
    }
    const mark = await screenMark({
      tenantId: person.tenantId,
      venue,
      screen: query.data.of,
      viewer,
      day: query.data.of === 'reservations' ? query.data.day : undefined,
    })
    return Response.json({ mark }, { headers: NO_STORE })
  } catch (error) {
    logError('screen_mark_failed', error)
    return new Response('Unavailable', { status: 500, headers: NO_STORE })
  }
}
