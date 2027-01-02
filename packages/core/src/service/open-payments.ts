// "A card payment at this venue is still open": one rule and one naming order, for the two things
// that end what Restro can do for it (#1290). Disconnecting the account and deleting the venue both
// wait until every payment has ended, because afterwards nothing can take a guest's money, let go of
// it or close the bill it was for: every service write is refused for a deleted venue
// (`lockLiveVenue`), the worker's too. Only the deletion goes on to ask about refunds.

import {
  paymentAccounts,
  paymentHolds,
  paymentRefunds,
  payments,
  type ReadTx,
  venueTables,
} from '@restro/db'
import { and, asc, eq, exists, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm'

import type { OpenCardPayment } from '../apply/venue-lifecycle'
import { accessRemovedAt } from '../payment-connection'
import { paidTwiceEndedSql } from './paid-twice'
import { OWN_REFUND_ORIGINS } from './refund-origins'
import { refundGivenUpSql } from './refund-result'
import { refundNotListedSql } from './refund-steps'

/** What a payment that is still open is called: everything the deletion names but a refund. */
export type OpenVenuePayment = Exclude<OpenCardPayment, { readonly what: 'refund' }>

/** How long a card is waited for whose hold's own deadline the provider never told Restro. */
const HOLD_LIFE = sql`interval '7 days'`

/**
 * The payment itself has not ended: it is not settled, a prepayment held for a booking included
 * (#582), or it is `unconfirmed` at a table: settled, but its card is held until a manager's answer
 * ends it. One answered "Paid twice" (D221) ends with its full refund, since no later answer comes. A
 * prepayment `unconfirmed` was closed as unresolved (#661), so nothing waits for it.
 */
const notEnded = or(
  isNull(payments.settledAt),
  and(
    eq(payments.state, 'unconfirmed'),
    ne(payments.kind, 'prepayment'),
    sql`not ${paidTwiceEndedSql}`,
  ),
) as SQL

/**
 * The first payment of the venue that is still open, or null: what refuses Disconnect, and the first
 * half of what refuses a deletion. A payment is open:
 * - while it has not ended (`notEnded`);
 * - or it has, with a card of its shared bill still being let go (`releasing`). The worker releases
 *   that card after the payment has ended, and may still learn that it was charged and owes it back.
 *   Only until the provider drops the hold by itself: an account that no longer answers can't block
 *   for good. Only a table's payment has such cards (`payments_group`).
 *
 * An ending nobody knows (`outcome_unknown`) is settled, so it is not open (Martin, D214).
 *
 * One that has not ended is named before one that only lets a card go, because somebody has to see to
 * it; then a table's payment, a booking's prepayment, a song request, and the oldest of them.
 */
export async function openVenuePayment(
  tx: Pick<ReadTx, 'select' | 'selectDistinct'>,
  venueId: string,
): Promise<OpenVenuePayment | null> {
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
  const [payment] = await tx
    .select({
      kind: payments.kind,
      name: venueTables.name,
      number: venueTables.number,
      releasing: sql<boolean>`not (${notEnded})`,
    })
    .from(payments)
    .leftJoin(
      venueTables,
      and(eq(venueTables.tenantId, payments.tenantId), eq(venueTables.id, payments.tableId)),
    )
    .where(and(eq(payments.venueId, venueId), or(notEnded, exists(cardLeft))))
    .orderBy(
      sql`case when ${notEnded} then 0 else 1 end`,
      sql`case ${payments.kind} when 'prepayment' then 1 when 'song_request' then 2 else 0 end`,
      asc(payments.createdAt),
      asc(payments.id),
    )
    .limit(1)
  if (payment === undefined) return null
  if (payment.kind === 'prepayment') return { what: 'prepayment' }
  if (payment.kind === 'song_request') return { what: 'song_request' }
  const { name, number, releasing } = payment
  return {
    what: 'table',
    label: name ?? number ?? '',
    numbered: name === null && number !== null,
    releasing,
  }
}

/**
 * The first thing that still holds card money at a venue somebody wants to delete, or null. It is
 * what `archiveVenue` asks under the venue's row lock, so no payment starts between the question and
 * the deletion: a payment's first command waits for that lock and is then refused.
 *
 * Wider than Disconnect by one thing: a refund Restro still has to send or read back
 * (`refundStillOpen`). Disconnecting keeps the account's reference and the worker goes on with the
 * refund; at a deleted venue it can't record one. The refund is named last.
 */
export async function openCardPayment(
  tx: Pick<ReadTx, 'select' | 'selectDistinct'>,
  venueId: string,
): Promise<OpenCardPayment | null> {
  const payment = await openVenuePayment(tx, venueId)
  if (payment !== null) return payment
  return (await refundStillOpen(tx, venueId)) ? { what: 'refund' } : null
}

/**
 * True while a refund of ours at the venue is still to be sent or read back. One already sent at an
 * account that is over for Restro is left out: a removed account never comes back (D213), so nobody
 * can read that refund again, and waiting for it would keep the venue for good. Restro's team is told
 * of it a day after it was sent, where the venue still stands then. Over means the recorded removal
 * (`accessRemovedAt`) of the account the card was charged at, never a refused key or a pause. So is
 * one the provider held and no longer lists (#1398): it is not read again either.
 *
 * One not sent yet at such an account does hold the deletion back: the worker's next run records that
 * it did not go through, or that its result isn't known, and tells whom it concerns. Once it is
 * recorded that nobody knows, nothing is waited for (`refundGivenUpSql`): a person's answer needs
 * nothing of the account.
 */
async function refundStillOpen(
  tx: Pick<ReadTx, 'select' | 'selectDistinct'>,
  venueId: string,
): Promise<boolean> {
  // One row per account and not per refund, however many of them wait.
  const waiting = await tx
    .selectDistinct({
      sent: sql<boolean>`${paymentRefunds.providerRefundRef} is not null`,
      providerKind: payments.providerKind,
      accountRef: sql<
        string | null
      >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef})`,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        inArray(paymentRefunds.origin, [...OWN_REFUND_ORIGINS]),
        isNull(paymentRefunds.failedAt),
        isNull(paymentRefunds.confirmedAt),
        sql`not ${refundGivenUpSql}`,
        sql`not ${refundNotListedSql}`,
      ),
    )
  if (waiting.length === 0) return false
  const [row = null] = await tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      checks: paymentAccounts.checks,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  return waiting.some(({ sent, providerKind, accountRef }) => {
    if (!sent) return true
    // A payment from before its own account was recorded was charged at the venue's (D213 §1).
    const charged = accountRef ?? (row?.providerKind === providerKind ? row.accountRef : null)
    return charged === null || !accessRemovedAt(row, { providerKind, accountRef: charged })
  })
}
