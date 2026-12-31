// A POS venue's tables beyond their tags (#960): archiving the tables gone from the POS's floor
// (D195 §2, §4) and linking a Guest table to another POS table (D194 §9). Menu-side writes, inside
// the caller's transaction: only the service write path calls them (`tables.remove_gone`,
// `floor.archive_gone` and `table.link`, `service/gone-tables.ts`), which checks the right, the
// sittings and the payments, and writes the Log entry.
//
// Archiving never deletes (D83): the table gets `archived_at`, its code hash stays on the row for
// the purge's tombstone, and the names of its code files are returned so the caller's token job
// removes them. A gone table the POS lists again later comes back as the mirror brings back any
// archived table (`till-tables.ts`): Not assigned, with the New badge and without a code.
//
// Linking moves the chosen POS table's place onto the Guest table (`places.table_id`), so the code
// and the guests' link stay with the Guest table and only the POS table under it changes. The Guest
// table's old place is unlinked first (one place per table, `places_table_id_unique`): the mirror
// gives it a fresh Not assigned table at the next floor read. The row the mirror made for the
// chosen POS table is archived (it is Not assigned, so it has no code). The Guest table takes the
// POS table's number, area, place in the area and bar at once; the next floor read would set the
// number, area and bar the same.

import { type DbPool, venueTables, withTenant } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm'

import type { Authority, Can } from '../access'
import { tillPlaces, tillVenueLinks } from '../connectors/till-venues'
import { codeFileNames } from './code-files'
import { requireJob, requireProof } from './place-check'

/** What `archiveTablesIn` did. */
export interface TablesArchived {
  /** The ids of the tables archived now, in id order. */
  readonly archived: readonly string[]
  /** The code files that must go (`codeFileNames` of each). */
  readonly retired: readonly string[]
}

/**
 * Archives these live tables of the venue (`archived_at` only; never deletes, D83). A table of
 * another venue, or one archived already, is left as it is. The caller has locked the rows.
 */
export async function archiveTablesIn(
  tx: WriteTx,
  can: Can<'tables.pos_tables'>,
  input: { readonly venueId: string; readonly tableIds: readonly string[]; readonly now: Date },
): Promise<TablesArchived> {
  requireProof(can, 'tables.pos_tables', { tenantId: can.tenantId, venueId: input.venueId })
  if (input.tableIds.length === 0) return { archived: [], retired: [] }
  const rows = await tx
    .update(venueTables)
    .set({ archivedAt: input.now })
    .where(
      and(
        inArray(venueTables.id, [...input.tableIds]),
        eq(venueTables.venueId, input.venueId),
        isNull(venueTables.archivedAt),
      ),
    )
    .returning({
      id: venueTables.id,
      qrToken: venueTables.qrToken,
      qrCodeHash: venueTables.qrCodeHash,
    })
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { archived: sorted.map((row) => row.id), retired: sorted.flatMap(codeFileNames) }
}

/** Why a link was refused. */
export type LinkRefusal =
  /** Either table is not a live table of the venue. */
  | 'table_missing'
  /** The venue's tables are its own, not a POS's (D194 §12). */
  | 'hand_made_venue'
  /** The table to link is not tagged Guest. */
  | 'not_guest'
  /** The chosen POS table is tagged Guest or Payment already: only a Not assigned one is free. */
  | 'table_tagged'
  /** Either table is gone from the POS's floor (D195): a gone table is not linked again. */
  | 'table_vanished'
  /** The two are the same table. */
  | 'same_table'

/** What `linkPosTableIn` answers. */
export type LinkResult =
  | { readonly ok: true; readonly retired: readonly string[] }
  | { readonly ok: false; readonly error: LinkRefusal }

/**
 * Links the Guest table `tableId` to the POS table `toTableId` stands for (see the header). The
 * caller has locked both table rows and checked that neither is open for phones.
 */
export async function linkPosTableIn(
  tx: WriteTx,
  can: Can<'tables.pos_tables'>,
  input: {
    readonly venueId: string
    readonly tableId: string
    readonly toTableId: string
    readonly now: Date
  },
): Promise<LinkResult> {
  requireProof(can, 'tables.pos_tables', { tenantId: can.tenantId, venueId: input.venueId })
  if (input.tableId === input.toTableId) return { ok: false, error: 'same_table' }
  const [link] = await tx
    .select({ bid: tillVenueLinks.bid })
    .from(tillVenueLinks)
    .where(eq(tillVenueLinks.venueId, input.venueId))
    .limit(1)
  if (link === undefined) return { ok: false, error: 'hand_made_venue' }
  const tables = await tx
    .select()
    .from(venueTables)
    .where(
      and(
        inArray(venueTables.id, [input.tableId, input.toTableId]),
        eq(venueTables.venueId, input.venueId),
        isNull(venueTables.archivedAt),
      ),
    )
  const guest = tables.find((table) => table.id === input.tableId)
  const target = tables.find((table) => table.id === input.toTableId)
  if (guest === undefined || target === undefined) return { ok: false, error: 'table_missing' }
  if (guest.tag !== 'guest') return { ok: false, error: 'not_guest' }
  if (target.tag !== 'not_assigned') return { ok: false, error: 'table_tagged' }

  const linked = await tx
    .select({ id: tillPlaces.id, tableId: tillPlaces.tableId, state: tillPlaces.state })
    .from(tillPlaces)
    .where(
      and(
        inArray(tillPlaces.tableId, [input.tableId, input.toTableId]),
        ne(tillPlaces.state, 'deleted'),
      ),
    )
    .for('update')
  const oldPlace = linked.find((place) => place.tableId === input.tableId)
  const newPlace = linked.find((place) => place.tableId === input.toTableId)
  // The mirror made every live table of a POS venue for a place; one without is not the POS's.
  if (newPlace === undefined) return { ok: false, error: 'table_missing' }
  if (newPlace.state !== 'active' || (oldPlace !== undefined && oldPlace.state !== 'active')) {
    return { ok: false, error: 'table_vanished' }
  }

  // One place per table: the old place lets go first.
  if (oldPlace !== undefined) {
    await tx
      .update(tillPlaces)
      .set({ tableId: null, updatedAt: input.now })
      .where(eq(tillPlaces.id, oldPlace.id))
  }
  await tx
    .update(tillPlaces)
    .set({ tableId: input.tableId, updatedAt: input.now })
    .where(eq(tillPlaces.id, newPlace.id))
  const archived = await archiveTablesIn(tx, can, {
    venueId: input.venueId,
    tableIds: [input.toTableId],
    now: input.now,
  })
  await tx
    .update(venueTables)
    .set({
      number: target.number ?? guest.number,
      areaId: target.areaId,
      sortKey: target.sortKey,
      barId: target.barId,
      isNew: false,
    })
    .where(eq(venueTables.id, input.tableId))
  return { ok: true, retired: archived.retired }
}

/**
 * The code files of those of `tableIds` (of the venue) that are archived: what the token job must
 * remove after an archive here (an archived row keeps its code, D83). Read after the archive
 * committed, so a table the archive left out keeps its file. A person's proof or the floor job's.
 */
export async function archivedCodeFiles(
  pool: DbPool,
  proof: Can<'tables.see'> | Authority<'floor'>,
  input: { readonly venueId: string; readonly tableIds: readonly string[] },
): Promise<string[]> {
  if ('key' in proof) {
    requireProof(proof, 'tables.see', { tenantId: proof.tenantId, venueId: input.venueId })
  } else requireJob(proof, 'floor', input.venueId)
  if (input.tableIds.length === 0) return []
  const rows = await withTenant(pool, proof.tenantId, (tx) =>
    tx
      .select({
        id: venueTables.id,
        qrToken: venueTables.qrToken,
        qrCodeHash: venueTables.qrCodeHash,
      })
      .from(venueTables)
      .where(
        and(
          inArray(venueTables.id, [...input.tableIds]),
          eq(venueTables.venueId, input.venueId),
          isNotNull(venueTables.archivedAt),
        ),
      )
      .orderBy(asc(venueTables.id)),
  )
  return rows.flatMap(codeFileNames)
}
