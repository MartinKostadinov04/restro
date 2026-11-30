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
// The write is an upsert on the item's key, from all the night's `added` sent orders, never a
// delta: the close writes the rows with the day's totals, and a late answer to an order of a
// closed night (`night-orders-reroll.ts`, #659) writes them again whole. So the app role holds
// UPDATE on the table, and still no DELETE. An item no order holds any more (a pay-first sent order
// taken off the bill by `payment.answer`) keeps its stored row: the table's checks allow no zero
// row and nothing may delete one.

import { nightItems, sentOrders } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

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
 * Writes the day's `night_items` from its `added` sent orders, setting an existing row's numbers
 * to the recomputed ones. The caller holds the night's counts lock. Returns how many rows it wrote.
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
    .onConflictDoUpdate({
      target: [nightItems.tenantId, nightItems.venueId, nightItems.serviceDate, nightItems.itemId],
      set: {
        quantity: sql`excluded.quantity`,
        amountMinor: sql`excluded.amount_minor`,
        sentOrders: sql`excluded.sent_orders`,
        ...stx.provenance,
      },
    })
    .returning({ itemId: nightItems.itemId })
  return written.length
}
