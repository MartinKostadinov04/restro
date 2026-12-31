// The checks of the writers that always need the same one permission (the permissions plan, §4):
// tables, areas, codes, menu routes, the floor. Each runs inside the write's own transaction, with
// the venue of the row the writer loaded and locked, before its first write. A failed one throws, so
// the transaction ends with nothing written; a refusal is never a quiet success.
//
// The person's reader takes no lock on the staff rows, as in `check.ts`: a write that began a moment
// before somebody lost a right may still finish, and their next one is refused.

import { venues } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { eq } from 'drizzle-orm'

import { type Authority, type Can, type JobPurpose, proves, type VenueKey } from '../access'
import { ApplyError } from './apply'

const notAllowed = (why: string) => new ApplyError('not_allowed', `not allowed: ${why}`)

/** Asks the one permission a write needs, at the venue of the row it loaded. */
export async function requireAt(
  tx: WriteTx,
  authority: Authority<'edit'>,
  key: VenueKey,
  venueId: string,
): Promise<void> {
  if ((await authority.can(tx, key, { venueId })) === null) throw notAllowed(`it needs ${key}`)
}

/** A proof handed over by a command that has already asked: it must be for this row's venue. */
export function requireProof<K extends VenueKey>(
  can: Can<K>,
  key: K,
  row: { readonly tenantId: string; readonly venueId: string },
): void {
  if (!proves(can, key, row as Parameters<typeof proves<K>>[2])) throw notAllowed(`it needs ${key}`)
}

/**
 * The same, for a writer that works on many rows of one venue and loads none before it writes: the
 * venue's own row says whose it is.
 */
export async function requireProofAt<K extends VenueKey>(
  tx: WriteTx,
  can: Can<K>,
  key: K,
  venueId: string,
): Promise<void> {
  const [venue] = await tx
    .select({ tenantId: venues.tenantId, venueId: venues.id })
    .from(venues)
    .where(eq(venues.id, venueId))
  if (venue === undefined) throw notAllowed(`it needs ${key}`)
  requireProof(can, key, venue)
}

/**
 * The place a read may answer for: the proof's own, never a venue named beside it. A read asks no
 * permission itself; the proof says somebody did, for this key at this venue.
 */
export function placeOf<K extends VenueKey>(
  can: Can<K>,
  key: K,
): { readonly tenantId: string; readonly venueId: string } {
  const { tenantId, venueId } = can
  requireProof(can, key, { tenantId, venueId: venueId ?? '' })
  return { tenantId, venueId: venueId ?? '' }
}

/** A writer only one of Restro's own jobs may use. */
export function requireJob<P extends JobPurpose>(
  authority: Authority<P>,
  purpose: P,
  venueId: string | null,
): void {
  if (!authority.isJob(purpose, venueId)) throw notAllowed(`only the ${purpose} job may`)
}
