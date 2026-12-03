// The name of an archived staff member comes off the bookings they took (D186, #788).
//
// `reservations.made_by` names the staff member who took a booking. Only the venue's purge erases
// a booking, so without this a member who ever took one would keep their name on it for as long as
// the venue exists, and their own row could never go (`purgeService` holds back a member any
// reservation names). Once the member's `retain_until` has passed (18 months after the archiving,
// `RECORD_RETENTION_MONTHS`, the same limit as the other old records), the worker's daily purge
// tick runs this command for each venue that has such a booking: it clears the name and nothing
// else. The booking stays, with its night, hour, status, spots and party, until the venue purge;
// the member's own row then goes with the purge's existing erase, once nothing else names them.
//
// It is an update through the service write path (rule 1), never a delete and never the purge
// role's: `restro_purge` only deletes. It writes no Log entry, as the worker's other housekeeping
// (`order.tidy`) writes none: an entry would either name the member, which is what is being
// removed, or say nothing anybody can use. The purge tick's own run counts what was cleared.

import { reservations, staffMembers } from '@restro/db'
import { and, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'

/**
 * Clears `made_by` on the venue's bookings whose maker was archived and is past their
 * `retain_until` at `stx.now`. Changes nothing when nothing is due, so a repeat is harmless.
 */
export async function clearArchivedMakers(stx: ServiceTx): Promise<ServiceResult> {
  const due = stx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(
      and(
        isNotNull(staffMembers.archivedAt),
        isNotNull(staffMembers.retainUntil),
        lte(staffMembers.retainUntil, stx.now),
      ),
    )
  // `updated_at` moves, so a form opened on one of these bookings before the clearing is refused
  // rather than writing the name back (`version.ts`), as a guest's erasure does.
  // counts-unaffected: only `made_by` and the provenance move; no counted column (kind, status,
  // party size, deleted_at, the times, the money record) does, so no night is touched (D144).
  const cleared = await stx.tx
    .update(reservations)
    .set({ madeBy: null, ...stx.provenance, updatedAt: sql`now()` })
    .where(and(eq(reservations.venueId, stx.venueId), inArray(reservations.madeBy, due)))
    .returning({ id: reservations.id })
  return accepted(null, { details: { changed: cleared.length > 0, cleared: cleared.length } })
}
