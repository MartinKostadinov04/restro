// The guest files of deleted venues, withdrawn again (#819, D76). Deleting a venue queues the jobs
// that take its guest files out: the venue index `v/<code>.json` (publish-files) and the table
// files `t/<code hash>.json` (publish-table-tokens) and the song queue file `q/<venue id>.json`,
// which holds guests' names (publish-song-queue, #1111). When the queue cannot take them, the venue is
// deleted all the same (the action answers `filesQueued: false`), and nothing else would ever
// withdraw them: a deleted venue gets no publish. So this run looks at every deleted venue of every
// organisation and withdraws what is still out, through the functions the two jobs use. It is
// idempotent: a venue whose files are gone costs one read per file and writes nothing.
//
// The table files to withdraw come from the venue's own tables. The deletion keeps the codes on
// them (D76: only the till link is released), so the file names it reported can be read again. A
// file that meanwhile names another venue is left alone (`withdrawTableTokenFiles`).
//
// It runs when the worker starts and every hour (`publish-withdraw-tick`). A venue restored while
// it runs is unpublished (D86), which has no files either; its next publish writes them back.
import type { PublishStore } from '@restro/assets'
import type { VenueId } from '@restro/core'
import { codeFileNames } from '@restro/core/apply'
import {
  authOrganization,
  type DbPool,
  venues,
  venueTables,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, inArray, isNotNull, isNull } from 'drizzle-orm'

import { withdrawVenueIndexOf } from './files'
import { writeOrganizationIndex } from './organization-index'
import { withdrawSongQueueOf } from './song-queue'
import { writeTableTokenFiles } from './table-tokens'

export interface WithdrawSweepDeps {
  readonly pool: DbPool
  readonly store: PublishStore
}

/** A deleted venue and the code files of its tables, sorted. */
export interface DeletedVenue {
  readonly venueId: VenueId
  readonly tableTokens: readonly string[]
}

/** What one run did. */
export interface WithdrawSweepReport {
  /** Deleted venues looked at. */
  readonly venues: number
  /** Venue indexes taken out of the store. */
  readonly indexesRemoved: number
  /** Table files taken out of the store. */
  readonly tableFilesRemoved: number
  /** Song queue files taken out of the store (#1111). */
  readonly songQueuesRemoved: number
  /** Organisations or venues whose look failed; the others went on. */
  readonly failed: number
}

/** The tenant's deleted venues, each with the code files of its tables (D76 keeps the codes). */
export async function deletedVenuesOf(pool: DbPool, tenantId: string): Promise<DeletedVenue[]> {
  return withTenant(pool, tenantId, async (tx) => {
    const deleted = await tx
      .select({ id: venues.id })
      .from(venues)
      .where(isNotNull(venues.archivedAt))
      .orderBy(venues.id)
    if (deleted.length === 0) return []
    const ids = deleted.map((venue) => venue.id as VenueId)
    const rows = await tx
      .select({
        venueId: venueTables.venueId,
        qrToken: venueTables.qrToken,
        qrCodeHash: venueTables.qrCodeHash,
      })
      .from(venueTables)
      .where(
        and(
          inArray(venueTables.venueId, ids),
          isNull(venueTables.archivedAt),
          isNotNull(venueTables.qrCodeHash),
        ),
      )
    return ids.map((venueId) => ({
      venueId,
      tableTokens: rows
        .filter((row) => row.venueId === venueId)
        .flatMap(codeFileNames)
        .sort(),
    }))
  })
}

/**
 * Withdraws the venue index, the table files and the song queue file of every deleted venue that still has them out,
 * and writes the organisation's index again where it has a deleted venue. Never throws for one
 * organisation's or venue's trouble: it is counted in `failed` and the rest go on.
 */
export async function withdrawDeletedVenues(
  deps: WithdrawSweepDeps,
  onFailure: (error: unknown) => void = () => undefined,
): Promise<WithdrawSweepReport> {
  const organisations = await withSystem(deps.pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  let looked = 0
  let indexesRemoved = 0
  let tableFilesRemoved = 0
  let songQueuesRemoved = 0
  let failed = 0
  for (const { id: tenantId } of organisations) {
    let deleted: DeletedVenue[]
    try {
      deleted = await deletedVenuesOf(deps.pool, tenantId)
    } catch (error) {
      failed += 1
      onFailure(error)
      continue
    }
    if (deleted.length === 0) continue
    for (const venue of deleted) {
      looked += 1
      try {
        const index = await withdrawVenueIndexOf(deps, { tenantId, venueId: venue.venueId })
        if (index?.removed === true) indexesRemoved += 1
        const tables = await writeTableTokenFiles(deps, {
          tenantId,
          venueId: venue.venueId,
          retired: venue.tableTokens,
        })
        if (tables.status === 'withdrawn') tableFilesRemoved += tables.removed
        const queue = await withdrawSongQueueOf(deps, { tenantId, venueId: venue.venueId })
        if (queue.status === 'withdrawn' && queue.removed) songQueuesRemoved += 1
      } catch (error) {
        failed += 1
        onFailure(error)
      }
    }
    // The organisation's index lists its live venues (D84): a deleted one leaves it.
    try {
      await writeOrganizationIndex(deps, tenantId)
    } catch (error) {
      failed += 1
      onFailure(error)
    }
  }
  return { venues: looked, indexesRemoved, tableFilesRemoved, songQueuesRemoved, failed }
}
