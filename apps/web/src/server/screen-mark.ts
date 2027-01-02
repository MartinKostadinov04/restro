// A staff screen's mark, as the page and the small route both make it (#1203): core's hash of the
// rows the screen reads, with what the access check has already read about the person, so a change
// of who they are at the venue shows at the next tick. The page makes it BEFORE it reads, so a
// change that lands between the two costs one refresh and is never missed.
import { createHash } from 'node:crypto'
import { serviceDate } from '@restro/core'
import { type MarkScreen, readScreenMark } from '@restro/core/service'

import { getPool } from './db'
import { logError } from './log'
import type { VenueViewer } from './venue-screen-rules'

/** What of the viewer is in the mark: the facts the access check reads for every screen. */
export type MarkViewer = Pick<
  VenueViewer,
  'sharedDevice' | 'venueRole' | 'menu' | 'design' | 'tables' | 'tonight' | 'settings'
>

export interface ScreenMarkRequest {
  readonly tenantId: string
  readonly venue: {
    readonly id: string
    readonly timezone: string
    readonly serviceDayEndsAt: string
  }
  readonly screen: MarkScreen
  readonly viewer: MarkViewer
  /** The service day the screen shows; absent is the venue's tonight. */
  readonly day?: string | undefined
}

export async function screenMark(request: ScreenMarkRequest): Promise<string> {
  const { tenantId, venue, screen, viewer } = request
  const day = request.day ?? serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
  const rows = await readScreenMark(getPool(), { tenantId, venueId: venue.id, screen, day })
  const { sharedDevice, venueRole, menu, design, tables, tonight } = viewer
  const facts = [
    sharedDevice,
    venueRole,
    menu,
    design,
    tables,
    tonight,
    [...viewer.settings].sort(),
  ]
  return createHash('sha256')
    .update(JSON.stringify([rows, ...facts]))
    .digest('base64url')
    .slice(0, 22)
}

/**
 * The mark of what a page is about to draw. Null where it could not be made: the page draws all the
 * same, and its first ask then differs, so it reads again.
 */
export async function drawnMark(request: ScreenMarkRequest): Promise<string | null> {
  try {
    return await screenMark(request)
  } catch (error) {
    logError('screen_mark_failed', error)
    return null
  }
}
