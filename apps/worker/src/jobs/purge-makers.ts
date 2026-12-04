// The daily purge tick's first service step (D186, #788): the name of a staff member archived
// 18 months ago (their `retain_until`) comes off the bookings they took, before `purgeService`
// runs, so the member's own row can then go with the existing erase once nothing else names them.
//
// It runs as the app role through `applyService` (`reservation_makers.clear`), venue by venue, as
// the worker's other steps do (`service-day.ts`, `order-tidy.ts`): it is an update of a service
// row, which rule 1 gives to the service write path, and `restro_purge` only deletes. A venue that
// fails is logged and skipped, so it never holds up the venues after it.

import { applyService } from '@restro/core/service'
import { type DbPool, withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'

import type { Logger } from '../logger'

/**
 * The venues of the organisation with a booking whose maker was archived and is past their
 * `retain_until` at `now`.
 */
export async function venuesWithArchivedMakers(
  pool: DbPool,
  tenantId: string,
  now: Date,
): Promise<string[]> {
  return withTenant(pool, tenantId, async (tx) => {
    const rows = await tx.execute<{ venue_id: string }>(sql`
      select distinct r.venue_id
        from restro.reservations r
        join restro.staff_members s on s.id = r.made_by
       where s.archived_at is not null
         and s.retain_until is not null
         and s.retain_until <= ${now}
       order by r.venue_id`)
    return rows.rows.map((row) => row.venue_id)
  })
}

/**
 * Clears the archived makers' names off the organisation's bookings, one venue at a time, and
 * answers how many bookings it cleared. `jobId` is the purge tick's run.
 */
export async function clearArchivedMakers(
  pool: DbPool,
  input: { readonly tenantId: string; readonly now: Date; readonly jobId: string },
  log: Pick<Logger, 'warn'>,
): Promise<number> {
  const { tenantId, now, jobId } = input
  let cleared = 0
  for (const venueId of await venuesWithArchivedMakers(pool, tenantId, now)) {
    try {
      const { result } = await applyService(
        pool,
        { type: 'reservation_makers.clear' },
        { tenantId, venueId, origin: 'worker', actor: { kind: 'system' }, jobId, now },
      )
      if (result.status === 'accepted' && typeof result.details.cleared === 'number') {
        cleared += result.details.cleared
      } else if (result.status === 'refused') {
        log.warn({ venueId, code: result.code }, 'purge: the makers of a venue were not cleared')
      }
    } catch (error) {
      log.warn({ venueId, err: error }, 'purge: the makers of a venue could not be cleared')
    }
  }
  return cleared
}
