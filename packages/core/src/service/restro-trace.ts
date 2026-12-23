// What Restro's team changed where the change itself stores nobody (D211, #1226): menus, tables,
// areas, venues, the organisation and its systems are rows with no actor column, so a change by the
// team leaves a line in the Log instead. The web hands this to core/apply's writers, for a team
// account only; the writer calls it inside its own transaction, so the line and the change are
// saved together or not at all. This is the crossing `appendLogEntry` allows from the menu side.

import { type DbPool, venues } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { asc, eq, isNull, type SQL } from 'drizzle-orm'

import type { ChangeTrace } from '../apply/change-trace'
import { serviceDate } from '../service-day'
import { provenanceOf } from './context'
import { operatorMayAct } from './grants'
import { appendLogEntry, type LogEntryInput } from './log'

/** One sign-in of Restro's team, and the action its lines belong to. */
interface TeamAction {
  readonly userId: string
  readonly sessionId: string
  readonly jobId: string
  /** The moment of the change (tests); now by default. */
  readonly now?: Date
}

/** Adds one line to the Log of every venue `where` finds; how many it found. */
async function lineInVenues(
  tx: WriteTx,
  by: TeamAction,
  where: SQL,
  entry: LogEntryInput,
): Promise<number> {
  const provenance = provenanceOf({
    origin: 'staff',
    actor: { kind: 'operator', userId: by.userId, sessionId: by.sessionId },
    jobId: by.jobId,
  })
  const found = await tx
    .select({
      id: venues.id,
      tenantId: venues.tenantId,
      timezone: venues.timezone,
      dayEndsAt: venues.serviceDayEndsAt,
    })
    .from(venues)
    .where(where)
    .orderBy(asc(venues.id))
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
  return found.length
}

/**
 * The trace of one action by an account of Restro's team. A change of one venue is a line in that
 * venue's Log, a deleted venue's included (it reads it again once restored). A change of the
 * organisation is one line in the Log of every venue that is not deleted: an organisation has no
 * Log of its own, so one with no venue yet keeps no line.
 */
export function restroTrace(by: TeamAction): ChangeTrace {
  return async (tx, change) => {
    const entry: LogEntryInput =
      change.what === 'venue_created' ||
      change.what === 'venue_deleted' ||
      change.what === 'venue_restored'
        ? { kind: `restro.${change.what}` }
        : { kind: 'restro.changed', reason: change.what }
    const where =
      change.venueId === null ? isNull(venues.archivedAt) : eq(venues.id, change.venueId)
    const lines = await lineInVenues(tx, by, where, entry)
    if (change.venueId !== null && lines === 0) {
      throw new Error('a change by the team names a venue that is not there')
    }
  }
}

/**
 * Writes down that Restro's team entered the organisation: one line in the Log of every venue that
 * is not deleted (D211). False, and nothing written, when this sign-in may not act as the team
 * there. The caller lets nobody in before this has committed, so nobody is in unseen. An
 * organisation with no venue yet keeps no line, as for a change of the organisation.
 */
export async function recordTeamEntry(
  pool: DbPool,
  by: TeamAction & { readonly tenantId: string },
): Promise<boolean> {
  return withTenantWrite(pool, by.tenantId, async (tx) => {
    if (!(await operatorMayAct(tx, by.tenantId, by))) return false
    await lineInVenues(tx, by, isNull(venues.archivedAt), { kind: 'restro.entered' })
    return true
  })
}
