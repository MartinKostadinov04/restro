// The lines of a sent order (#77), apart from Send so the guards (#78) and the sent order's moves
// read them, and give them back, without importing Send.

import { sentOrderNotes } from '@restro/db'
import { inArray } from 'drizzle-orm'

import { newId } from '../ids'
import { orderFromRow, returnSentLines, tidyOrder } from '../table-order'
import type { ServiceTx } from './definition'
import { writeOrder } from './order'
import type { SentOrder } from './rows'
import { sentOrderLinesOf } from './sent-order-line'

export { type SentOrderLine, SentOrderLineSchema, sentOrderLinesOf } from './sent-order-line'

/** The notes kept apart from these sent orders' lines, by line id. */
export async function sentOrderNotesOf(
  stx: ServiceTx,
  sentOrderIds: readonly string[],
): Promise<Map<string, string>> {
  if (sentOrderIds.length === 0) return new Map()
  const rows = await stx.tx
    .select({ lineId: sentOrderNotes.lineId, note: sentOrderNotes.note })
    .from(sentOrderNotes)
    .where(inArray(sentOrderNotes.sentOrderId, [...sentOrderIds]))
  return new Map(rows.map((row) => [row.lineId, row.note]))
}

/**
 * Puts the lines of these sent orders back on the table's order, with their notes, when the order
 * is still their sitting's (a new group never gets the last group's lines). The caller holds the
 * table's order.
 */
export async function giveLinesBack(stx: ServiceTx, sent: readonly SentOrder[]): Promise<void> {
  if (sent.length === 0) return
  const table = sent[0]?.tableId
  if (table === undefined) return
  const row = stx.rows.heldOrder(table)
  if (row === null) return
  const ours = sent.filter((one) => one.sittingId === row.sittingId)
  if (ours.length === 0) return
  const notes = await sentOrderNotesOf(
    stx,
    ours.map((one) => one.id),
  )
  const now = (await stx.dbNow()).getTime()
  const current = tidyOrder(orderFromRow(row), now).order
  const lines = ours.flatMap((one) =>
    sentOrderLinesOf(one.lines).map((line) => ({ ...line, note: notes.get(line.id) ?? '' })),
  )
  await writeOrder(
    stx,
    row,
    returnSentLines(current, lines, now, () => newId('ol')),
  )
}
