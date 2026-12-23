// What Restro's team changed where the change itself stores nobody (D211, #1226): menus, tables,
// areas, venues, the organisation and its systems are rows with no actor column, so a change by the
// team leaves a line in the Log instead. The web hands this to core/apply's writers, for a team
// account only; the writer calls it inside its own transaction, so the line and the change are
// saved together or not at all. This is the crossing `appendLogEntry` allows from the menu side.

import { venues } from '@restro/db'
import { asc, eq, isNull } from 'drizzle-orm'

import type { ChangeTrace } from '../apply/change-trace'
import { serviceDate } from '../service-day'
import { provenanceOf } from './context'
import { appendLogEntry, type LogEntryInput } from './log'

/**
 * The trace of one action by an account of Restro's team. A change of one venue is a line in that
 * venue's Log, a deleted venue's included (it reads it again once restored). A change of the
 * organisation is one line in the Log of every venue that is not deleted: an organisation has no
 * Log of its own, so one with no venue yet keeps no line.
 */
export function restroTrace(by: {
  readonly userId: string
  readonly sessionId: string
  readonly jobId: string
  /** The moment of the change (tests); now by default. */
  readonly now?: Date
}): ChangeTrace {
  const provenance = provenanceOf({
    origin: 'staff',
    actor: { kind: 'operator', userId: by.userId, sessionId: by.sessionId },
    jobId: by.jobId,
  })
  return async (tx, change) => {
    const found = await tx
      .select({
        id: venues.id,
        tenantId: venues.tenantId,
        timezone: venues.timezone,
        dayEndsAt: venues.serviceDayEndsAt,
      })
      .from(venues)
      .where(change.venueId === null ? isNull(venues.archivedAt) : eq(venues.id, change.venueId))
      .orderBy(asc(venues.id))
    if (change.venueId !== null && found.length === 0) {
      throw new Error('a change by the team names a venue that is not there')
    }
    const entry: LogEntryInput =
      change.what === 'venue_created' ||
      change.what === 'venue_deleted' ||
      change.what === 'venue_restored'
        ? { kind: `restro.${change.what}` }
        : { kind: 'restro.changed', reason: change.what }
    for (const venue of found) {
      await appendLogEntry(
        tx,
        {
          tenantId: venue.tenantId,
          venueId: venue.id,
          serviceDate: serviceDate(by.now ?? new Date(), venue.timezone, venue.dayEndsAt),
          provenance,
          via: null,
        },
        entry,
      )
    }
  }
}
