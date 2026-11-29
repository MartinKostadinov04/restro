// What each item sold on a closed night (#359; D144 part 2): one `night_items` row per item that
// reached a bill, written by `service_day.close` in the same transaction as the day's totals.
//
//   - Only the day's sent orders in state `added` count: an order that never reached the bill
//     sold nothing. The totals' `addedMinor` is the same rule, so the two agree.
//   - An item is counted, not its options. An option is not a thing a bar sells: a double of a
//     spirit is the same bottle. The options' price is in `amount_minor` all the same, because
//     the stored unit price (`unitMinor`) already has the options' deltas in it. If a club ever
//     wants options counted, that is a column on this table, not a second table.
//   - `quantity` adds the lines' quantities, `amount_minor` their `unitMinor × qty` (the money
//     module, as Send prices a line), and `sent_orders` counts the orders the item was in: the
//     same item on two lines of one order is one order.
//   - The item's name is not stored (rule 3, D75): a reader joins our node id to the menu.
//
// The app role holds SELECT and INSERT on the table and no UPDATE, on purpose, so the write is
// `on conflict do nothing`, not an upsert. Nothing rewrites a night's orders today: a repeat
// close returns early on the day's `service_days` row, and the re-roll of a closed night only
// redoes the door's counts (`reservation-counts.ts`). A night's rows are therefore written once,
// with the totals, and only when that insert actually wrote the day's row.
//
// Known edge, not handled here: staff can still answer an Unconfirmed sent order "found" after the
// night closed (`sent_order.answer` checks no day). That only ever adds an `added` order, never
// removes one, so no row here could have to go; the totals ignore that order too, and so does
// this table.

import { nightItems, sentOrders } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { addMinor, multiplyMinor } from '../money'
import type { ServiceTx } from './definition'
import { sentOrderLinesOf } from './sent-lines'

interface Sold {
  quantity: number
  amountMinor: number
  orders: number
}

/**
 * Aggregates the lines of the day's `added` sent orders by item id, in the order the items first
 * appear. Lines that fail their schema are dropped by `sentOrderLinesOf`, as everywhere.
 */
export function soldItems(
  orders: readonly { readonly lines: unknown }[],
): Map<string, { quantity: number; amountMinor: number; sentOrders: number }> {
  const sold = new Map<string, Sold>()
  for (const order of orders) {
    const inThisOrder = new Set<string>()
    for (const line of sentOrderLinesOf(order.lines)) {
      const entry = sold.get(line.itemId) ?? { quantity: 0, amountMinor: 0, orders: 0 }
      entry.quantity = addMinor(entry.quantity, line.qty)
      entry.amountMinor = addMinor(entry.amountMinor, multiplyMinor(line.unitMinor, line.qty))
      if (!inThisOrder.has(line.itemId)) {
        inThisOrder.add(line.itemId)
        entry.orders += 1
      }
      sold.set(line.itemId, entry)
    }
  }
  return new Map(
    [...sold].map(([itemId, entry]) => [
      itemId,
      { quantity: entry.quantity, amountMinor: entry.amountMinor, sentOrders: entry.orders },
    ]),
  )
}

/**
 * Writes the closed day's `night_items`. The caller has locked the day's sent orders and calls
 * this only when it wrote the day's `service_days` row. Returns how many rows it wrote.
 */
export async function writeNightItems(stx: ServiceTx, day: string): Promise<number> {
  const added = await stx.tx
    .select({ lines: sentOrders.lines })
    .from(sentOrders)
    .where(
      and(
        eq(sentOrders.venueId, stx.venueId),
        eq(sentOrders.serviceDate, day),
        eq(sentOrders.state, 'added'),
      ),
    )
  const rows = [...soldItems(added)].map(([itemId, sold]) => ({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: day,
    itemId,
    quantity: sold.quantity,
    amountMinor: sold.amountMinor,
    sentOrders: sold.sentOrders,
    ...stx.provenance,
  }))
  if (rows.length === 0) return 0
  const written = await stx.tx
    .insert(nightItems)
    .values(rows)
    .onConflictDoNothing()
    .returning({ itemId: nightItems.itemId })
  return written.length
}
