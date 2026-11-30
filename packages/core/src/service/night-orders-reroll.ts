// A late answer re-writes the closed night's order numbers (#659; D144). `sent_order.answer` (and
// `payment.answer` for a pay-first sent order) can settle a sent order of a night that already has its
// `service_days` row: Unconfirmed is a settled state, so the close lets the night go with one. D144
// says a night that is written again is written whole, so the answer re-writes what the night says
// about its sent orders, in the command's own transaction, after the command's row locks, under the
// night's counts lock (`lockNightCounts`, the one the close and the door's re-roll take).
//
// What is re-rolled, and why only that: the keys of `service_days.totals` whose only source is the
// `sent_orders` rows (`SENT_ORDER_TOTAL_KEYS`: how many orders, how many added / not sent /
// unconfirmed, what reached the bill) and the night's `night_items`, which come from the same
// rows. Every other key stays as the close stored it: the sittings, waiter calls, alerts, pauses,
// payments and guest events are other rows, some of which expire after 31 days, so counting them
// again would erase the night's record (D144: nothing recomputes a night from rows that have since
// been swept). `posAnswerSeconds` reads the sent orders but joins the Log (31 days) and counts
// only the POS's own answers, which a person's late answer is not; it stays as stored too.
//
// This is a separate path from the engine's re-roll of touched nights (`rerollClosedNights`): a
// reservation edit of a past night must never recompute order keys, since sent orders go after 18
// months while reservations never expire. A night whose answered order has passed its retention
// is never recomputed, since the rest of its orders may be gone.
import { serviceDays } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import type { ServiceTx } from './definition'
import { writeNightItems } from './night-items'
import { lockNightCounts } from './reservation-counts'

/**
 * The totals keys that are counted from the `sent_orders` rows alone: the same five
 * `serviceDayTotals` (service-day-close.ts) writes at the close, by the same rules. They are
 * counted here, not by calling it, because that module imports the payment routes, which
 * import this one (a cycle); the test of a late answer reads them against the close's.
 */
export const SENT_ORDER_TOTAL_KEYS = [
  'sentOrders',
  'sentOrdersAdded',
  'sentOrdersNotSent',
  'sentOrdersUnconfirmed',
  'addedMinor',
] as const

/** The night's order numbers, counted from its sent orders. */
async function sentOrderTotals(stx: ServiceTx, day: string) {
  const result = await stx.tx.execute<Record<(typeof SENT_ORDER_TOTAL_KEYS)[number], string>>(sql`
    select
      count(*) as "sentOrders",
      count(*) filter (where state = 'added') as "sentOrdersAdded",
      count(*) filter (where state = 'not_sent') as "sentOrdersNotSent",
      count(*) filter (where state = 'unconfirmed') as "sentOrdersUnconfirmed",
      coalesce(sum(total_minor) filter (where state = 'added'), 0) as "addedMinor"
    from restro.sent_orders
    where venue_id = ${stx.venueId} and service_date = ${day}`)
  const row = result.rows[0]
  if (row === undefined) throw new Error('the sent order totals query returned no row')
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]))
}

/**
 * Re-writes the order numbers of a night if that night is closed and its orders are all still
 * there. Call it last in a command that moved a sent order of the night. Returns whether it wrote.
 */
export async function rerollNightOrders(
  stx: ServiceTx,
  night: { readonly day: string; readonly retainUntil: Date | null },
): Promise<boolean> {
  // Before looking at whether the night is closed: a close in flight finishes first.
  await lockNightCounts(stx.tx, stx.venueId, night.day)
  const [closed] = await stx.tx
    .select({ serviceDate: serviceDays.serviceDate })
    .from(serviceDays)
    .where(and(eq(serviceDays.venueId, stx.venueId), eq(serviceDays.serviceDate, night.day)))
  if (closed === undefined) return false
  if (night.retainUntil !== null && night.retainUntil <= (await stx.dbNow())) return false
  const orders = await sentOrderTotals(stx, night.day)
  await stx.tx
    .update(serviceDays)
    .set({
      totals: sql`${serviceDays.totals} || ${JSON.stringify(orders)}::jsonb`,
      ...stx.provenance,
    })
    .where(and(eq(serviceDays.venueId, stx.venueId), eq(serviceDays.serviceDate, night.day)))
  await writeNightItems(stx, night.day)
  return true
}
