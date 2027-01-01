// The orders of a visit that are not settled: what closing an emptied bill and paying a whole bill on
// the guests' own table (D221) both wait for. Apart from `sent-order.ts`, which the payments may not
// import: its commands reach the payments' own.

import { pauses, sentOrders } from '@restro/db'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { ServiceTx } from './definition'

/** The cause of the table pause an Unconfirmed sent order raises. */
export const ORDER_UNCONFIRMED_CAUSE = 'order_unconfirmed'

/** What the visit's orders say about closing its bills. */
export interface OpenOrders {
  /** One waits or is on its way. */
  readonly orderOpen: boolean
  /** One is unconfirmed and nobody has dealt with it. */
  readonly orderUnconfirmed: boolean
}

/**
 * The orders of this visit that are not settled: one that waits or is on its way, and one that is
 * unconfirmed and nobody has dealt with (its pause still stands and no reading has shown it on a
 * bill). One the POS holds for a waiter's approval is not among them: it reached the POS, its state
 * never changes again, and the POS refuses to close a bill that holds it.
 */
export async function openOrders(
  stx: ServiceTx,
  tableId: string,
  sittingId: string,
): Promise<OpenOrders> {
  const rows = await stx.tx
    .selectDistinct({ unconfirmed: sql<boolean>`${sentOrders.state} = 'unconfirmed'` })
    .from(sentOrders)
    .where(
      and(
        eq(sentOrders.sittingId, sittingId),
        or(
          inArray(sentOrders.state, ['waiting', 'sending', 'checking']),
          and(
            eq(sentOrders.state, 'unconfirmed'),
            isNull(sentOrders.matchedLines),
            sql`exists (select 1 from ${pauses} where ${pauses.scope} = 'table'
              and ${pauses.targetId} = ${tableId} and ${pauses.cause} = ${ORDER_UNCONFIRMED_CAUSE}
              and ${pauses.liftedAt} is null)`,
          ),
        ),
      ),
    )
  return {
    orderOpen: rows.some((row) => !row.unconfirmed),
    orderUnconfirmed: rows.some((row) => row.unconfirmed),
  }
}
