// "A card payment at this venue is still open": one rule, for the two things that end what Restro
// can do for it (#1290). Disconnecting the account and deleting the venue both wait until every
// payment has ended, because afterwards nothing can take a guest's money, let go of it or close the
// bill it was for: every service write is refused for a deleted venue (`lockLiveVenue`), the
// worker's too.

import { paymentHolds, paymentRefunds, payments, type ReadTx, venueTables } from '@restro/db'
import { and, asc, eq, exists, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm'

import type { OpenCardPayment } from '../apply/venue-lifecycle'
import { OWN_REFUND_ORIGINS } from './refund-origins'

/** How long a card is waited for whose hold's own deadline the provider never told Restro. */
const HOLD_LIFE = sql`interval '7 days'`

/**
 * A payment of the venue is open:
 * - not settled, a prepayment held for a booking included (#582);
 * - `unconfirmed` at a table: settled, but its card is held until a manager's answer ends it. A
 *   prepayment `unconfirmed` was closed as unresolved (#661), so nothing waits for it;
 * - settled, with a card of its shared bill still being let go. The worker releases that card after
 *   the payment has ended, and may still learn that it was charged and owes it back. Only until the
 *   provider drops the hold by itself: an account that no longer answers can't block for good.
 *
 * An ending nobody knows (`outcome_unknown`) is settled, so it is not open (Martin, D214).
 */
export function openPaymentWhere(tx: Pick<ReadTx, 'select'>, venueId: string): SQL | undefined {
  const cardLeft = tx
    .select({ one: sql`1` })
    .from(paymentHolds)
    .where(
      and(
        eq(paymentHolds.tenantId, payments.tenantId),
        eq(paymentHolds.paymentId, payments.id),
        isNull(paymentHolds.settledAt),
        sql`coalesce(${paymentHolds.captureBefore}, ${paymentHolds.createdAt} + ${HOLD_LIFE}) > now()`,
      ),
    )
  return and(
    eq(payments.venueId, venueId),
    or(
      isNull(payments.settledAt),
      and(eq(payments.state, 'unconfirmed'), ne(payments.kind, 'prepayment')),
      exists(cardLeft),
    ),
  )
}

/**
 * The first thing that still holds card money at a venue somebody wants to delete, or null. It is
 * what `archiveVenue` asks under the venue's row lock, so no payment starts between the question and
 * the deletion: a payment's first command waits for that lock and is then refused.
 *
 * Wider than Disconnect by one thing: a refund Restro still has to send or read back. Disconnecting
 * keeps the account's reference and the worker goes on with the refund; at a deleted venue it can't
 * record one. The order is the order they are named in: a table's payment, a booking's prepayment,
 * a song request, a refund.
 */
export async function openCardPayment(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
): Promise<OpenCardPayment | null> {
  const [payment] = await tx
    .select({ kind: payments.kind, name: venueTables.name, number: venueTables.number })
    .from(payments)
    .leftJoin(
      venueTables,
      and(eq(venueTables.tenantId, payments.tenantId), eq(venueTables.id, payments.tableId)),
    )
    .where(openPaymentWhere(tx, venueId))
    .orderBy(
      sql`case ${payments.kind} when 'prepayment' then 1 when 'song_request' then 2 else 0 end`,
      asc(payments.createdAt),
      asc(payments.id),
    )
    .limit(1)
  if (payment !== undefined) {
    if (payment.kind === 'prepayment') return { what: 'prepayment' }
    if (payment.kind === 'song_request') return { what: 'song_request' }
    const { name, number } = payment
    return {
      what: 'table',
      label: name ?? number ?? '',
      numbered: name === null && number !== null,
    }
  }
  const [refund] = await tx
    .select({ id: paymentRefunds.id })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        inArray(paymentRefunds.origin, [...OWN_REFUND_ORIGINS]),
        isNull(paymentRefunds.failedAt),
        isNull(paymentRefunds.confirmedAt),
      ),
    )
    .limit(1)
  return refund === undefined ? null : { what: 'refund' }
}
