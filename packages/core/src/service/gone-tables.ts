// Tables gone from the POS's floor (D195; #960), and the Table manager's link (D194 §9).
//
// A complete floor reading that no longer lists a table makes it gone (`apply/floor.ts`): it counts
// nowhere, keeps its tag and its code, and its open sitting pauses. Three commands end that:
// - `tables.remove_gone`: the owner's Remove now (D195 §2), from the grouped notification or the
//   Table manager. It archives the gone tables the owner was shown, at once.
// - `floor.archive_gone`: the floor reading's automatic archive (D195 §4), for the gone tables that
//   have been gone 7 days and missed 3 complete readings (`dueForArchive`).
// - `table.link`: the owner moves a POS table under a listed Guest table (D194 §9), so the Guest
//   table keeps its code and only the POS table it stands for changes.
//
// Both archives leave out, until it ends, a table open for phones and a Payment table a payment
// holds (its lease's holder is a payment still on its way or unconfirmed, as the payment queue
// sees it, or a payment not settled names it). The archive never deletes (D83): it retires the code
// and keeps the row (`apply/pos-tables.ts`). Each archive answers how many it archived and how many
// it left; the caller removes the code files (`archivedCodeFiles`). A POS zone whose last live
// table either archive took goes with it, in the same transaction (D198 §1): archived, never
// deleted, and back with its hall.
//
// Locks, in the ledger's order (`lock-order.ts`): the venue row FOR UPDATE (the engine:
// `venueLock: 'update'`), so a floor reading, which takes it FOR SHARE before it writes a place,
// never crosses one of these; then the tables' sittings; then the Payment tables' leases; then the
// table rows.

import { PAYMENT_FINAL_STATES, payments, venueTables } from '@restro/db'
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import { archiveTablesIn, linkPosTableIn } from '../apply/pos-tables'
import { archiveEmptyZonesIn } from '../apply/till-tables'
import { idSchema } from '../ids'
import { defineCommand, type ServiceTx } from './definition'
import { tableIsGone } from './guest-tables'
import { lockLeases } from './leases'
import { accepted, refused, type ServiceResult } from './results'

const tableId = idSchema('tb')

/** The most tables one archive names (a venue has far fewer; the token job's own bound). */
export const MAX_GONE_TABLES = 500

const tableIds = z.array(tableId).min(1).max(MAX_GONE_TABLES)

/** Why a gone table was archived: the owner's Remove now, or the automatic archive (Log reason). */
export const GONE_ARCHIVE_REASONS = {
  owner: 'tables_removed',
  automatic: 'tables_archived',
} as const

/** The Log reason of a link. */
export const TABLE_LINKED_REASON = 'table_linked'

/**
 * The Payment tables among `ids` that a payment holds: the lease's holder is a payment that is not
 * settled, or unconfirmed (it keeps its table until answered), or a payment that is not settled
 * names the table. The leases are locked, in one call.
 */
async function heldPaymentTables(stx: ServiceTx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const leases = await lockLeases(
    stx,
    ids.map((key) => ({ scope: 'payment_table', key }) as const),
  )
  const holders = new Map<string, string>()
  for (const id of ids) {
    const holder = leases.get(`payment_table:${id}`)?.holder ?? null
    if (holder !== null) holders.set(holder, id)
  }
  const rows = await stx.tx
    .select({ id: payments.id, tableId: payments.paymentTableId, state: payments.state })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        or(
          holders.size === 0 ? sql`false` : inArray(payments.id, [...holders.keys()]),
          and(inArray(payments.paymentTableId, [...ids]), isNull(payments.settledAt)),
        ),
      ),
    )
  const held = new Set<string>()
  const found = new Set(rows.map((row) => row.id))
  for (const row of rows) {
    const asHolder = holders.get(row.id)
    if (asHolder !== undefined) {
      if (row.state === 'unconfirmed' || !isSettled(row.state)) held.add(asHolder)
    }
    if (row.tableId !== null && ids.includes(row.tableId) && !isSettled(row.state)) {
      held.add(row.tableId)
    }
  }
  // A holder with no payment row of this venue: held, as the payment queue sees it.
  for (const [holder, id] of holders) if (!found.has(holder)) held.add(id)
  return held
}

/** A final payment state: the payment is over (its `settled_at` is set exactly then). */
function isSettled(state: string): boolean {
  return (PAYMENT_FINAL_STATES as readonly string[]).includes(state)
}

/**
 * Archives those of `ids` that are live, gone tables of the venue (D195), leaving out a table open
 * for phones and a Payment table a payment holds. Logs one `settings.changed` entry when it
 * archived any. Answers how many it archived and how many it left out.
 */
async function archiveGone(
  stx: ServiceTx,
  ids: readonly string[],
  reason: string,
): Promise<ServiceResult> {
  const wanted = [...new Set(ids)].sort()
  const gone = await stx.tx
    .select({ id: venueTables.id, tag: venueTables.tag })
    .from(venueTables)
    .where(
      and(
        inArray(venueTables.id, wanted),
        eq(venueTables.venueId, stx.venueId),
        isNull(venueTables.archivedAt),
        tableIsGone,
      ),
    )
    .orderBy(asc(venueTables.id))
  if (gone.length === 0) return accepted(null, { details: { archived: 0, left: 0 } })
  const goneIds = gone.map((table) => table.id)
  const open = await stx.rows.openSittings(goneIds, 'share')
  const held = await heldPaymentTables(
    stx,
    gone.filter((table) => table.tag === 'payment').map((table) => table.id),
  )
  stx.rows.claim('table', goneIds)
  // The rows, and their state again under the lock: a reading may have listed one since.
  const locked = await stx.tx
    .select({ id: venueTables.id })
    .from(venueTables)
    .where(and(inArray(venueTables.id, goneIds), isNull(venueTables.archivedAt), tableIsGone))
    .orderBy(asc(venueTables.id))
    .for('update')
  const lockedIds = new Set(locked.map((row) => row.id))
  const free = goneIds.filter(
    (id) => lockedIds.has(id) && (open.get(id) ?? null) === null && !held.has(id),
  )
  const left = goneIds.filter((id) => lockedIds.has(id)).length - free.length
  const can = stx.proof('tables.pos_tables')
  const result = await archiveTablesIn(stx.tx, can, {
    venueId: stx.venueId,
    tableIds: free,
    now: stx.now,
  })
  // D198 §1: a zone goes with its last table. `zonesArchived` tells the caller the venue's booking
  // file, which offers its zones, must follow.
  const zones =
    result.archived.length > 0
      ? await archiveEmptyZonesIn(stx.tx, can, { venueId: stx.venueId, now: stx.now })
      : []
  if (result.archived.length > 0) {
    await stx.log({
      kind: 'settings.changed',
      reason,
      details: { archived: result.archived.length, left },
    })
  }
  return accepted(null, {
    details: {
      archived: result.archived.length,
      left,
      ...(zones.length > 0 ? { zonesArchived: zones.length } : {}),
    },
  })
}

/** `tables.remove_gone` (D195 §2): the owner's Remove now, for the gone tables shown to them. */
export function removeGoneTables() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('tables.remove_gone'), tableIds }),
    origins: ['staff'],
    permission: 'settings.payment_tables',
    asks: 'tables.pos_tables',
    proves: { key: 'tables.pos_tables' },
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: (stx, command) => archiveGone(stx, command.tableIds, GONE_ARCHIVE_REASONS.owner),
  })
}

/** `floor.archive_gone` (D195 §4): the floor reading's automatic archive of the tables due. */
export function archiveGoneTables() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('floor.archive_gone'), tableIds }),
    origins: ['worker'],
    permission: null,
    proves: { key: 'tables.pos_tables', reason: 'floor' },
    venueLock: 'update',
    idempotency: 'by_state',
    handle: (stx, command) => archiveGone(stx, command.tableIds, GONE_ARCHIVE_REASONS.automatic),
  })
}

/**
 * `table.link` (D194 §9): the listed Guest table `tableId` takes the place of the POS table
 * `toTableId` stands for (a Not assigned table that is listed), keeping its code. Refused
 * `table_tagged` for a Guest or Payment target, `table_vanished` when either is gone, `table_open`
 * when either is open for phones, `not_guest` when the table to link is not Guest, and
 * `hand_made_venue` on a venue whose tables are its own.
 */
export function linkPosTable() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('table.link'), tableId, toTableId: tableId }),
    origins: ['staff'],
    permission: 'settings.payment_tables',
    asks: 'tables.pos_tables',
    proves: { key: 'tables.pos_tables' },
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    async handle(stx, command): Promise<ServiceResult> {
      if (command.tableId === command.toTableId) return refused(null, 'invalid_command')
      const both = [command.tableId, command.toTableId].sort()
      const here = await stx.tx
        .select({ id: venueTables.id })
        .from(venueTables)
        .where(and(inArray(venueTables.id, both), eq(venueTables.venueId, stx.venueId)))
      if (here.length !== both.length) return refused(null, 'table_missing')
      const open = await stx.rows.openSittings(both, 'share')
      if (both.some((id) => (open.get(id) ?? null) !== null)) return refused(null, 'table_open')
      stx.rows.claim('table', both)
      await stx.tx
        .select({ id: venueTables.id })
        .from(venueTables)
        .where(and(inArray(venueTables.id, both), eq(venueTables.venueId, stx.venueId)))
        .orderBy(asc(venueTables.id))
        .for('update')
      const result = await linkPosTableIn(stx.tx, stx.proof('tables.pos_tables'), {
        venueId: stx.venueId,
        tableId: command.tableId,
        toTableId: command.toTableId,
        now: stx.now,
      })
      if (!result.ok) {
        return refused(null, result.error === 'same_table' ? 'invalid_command' : result.error)
      }
      await stx.log({
        kind: 'settings.changed',
        tableId: command.tableId,
        reason: TABLE_LINKED_REASON,
      })
      return accepted(null, { details: { linked: true } })
    },
  })
}
