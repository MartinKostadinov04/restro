// A not-served line on a bill that used a party's prepayment (D181, "Refunds on a bill that used the
// credit"; #683): the reads that tie the booking's prepayment to the bill it was taken off.
//
// Ivan's bill is €210, the credit took off €200 and his card paid €10. The €30 bottle cannot be
// served, so €30 goes back: €10 to the card that paid, then €20 to the booking's prepayment
// (`refundAdvanceLine` in refund-line.ts). Each refund is a row of the payment it refunds: the card's
// on the bill, the prepayment's on the prepayment, with the bill's line position (`line_position`).
// So each payment's `refunded_minor` is the sum of its own refunds, the provider's reading of the
// prepayment (`payment.observe`) names its row by Restro's stamp, and no money is counted on a
// payment it did not leave.
//
// A prepayment's `line` row is always of the one bill that holds its advance: a reservation's
// advance is held by one payment at a time (`payments_advance_reservation_unique`), and only a
// captured bill has a line to refund. That bill is found by the advance, never stored twice. Plain
// reads: nothing here locks or writes.

import { paymentRefunds, payments, type ReadTx, reservations } from '@restro/db'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import { type RefundResultRow, refundAnswerColumns } from './refund-result'
import { refundWaitsForAccessSql } from './refund-steps'
import { advanceHeld } from './reservations/money'

/** The read side of a transaction. */
type Readable = Pick<ReadTx, 'select'>

/** The bill a booking's prepayment was taken off: the payment that holds its advance (D181). */
export const advanceBill = alias(payments, 'advance_bill')

/** The same bill inside {@link refundBillIdSql}, under a name of its own. */
const refundedBill = alias(payments, 'b')

/**
 * The join from a booking's prepayment (`prepayment`, a `payments` row) to the bill that holds its
 * advance: none for a table's payment, or for a prepayment no bill holds.
 */
export function advanceBillOn(prepayment: typeof payments) {
  return and(
    eq(prepayment.kind, 'prepayment'),
    eq(advanceBill.venueId, prepayment.venueId),
    eq(advanceBill.advanceReservationId, prepayment.reservationId),
    advanceHeld(advanceBill),
  )
}

/**
 * The booking's prepayment a bill took off (D181): the payment the reservation's money came by, as
 * `advanceOf` found it at the claim; null where the bill holds no advance or the prepayment is gone.
 */
export async function advancePrepaymentOf(
  tx: Readable,
  bill: { readonly venueId: string; readonly advanceReservationId: string | null },
): Promise<typeof payments.$inferSelect | null> {
  if (bill.advanceReservationId === null) return null
  const [row] = await tx
    .select({ payment: payments })
    .from(reservations)
    .innerJoin(
      payments,
      and(
        eq(payments.tenantId, reservations.tenantId),
        eq(payments.id, reservations.prepayPaymentId),
        eq(payments.kind, 'prepayment'),
      ),
    )
    .where(
      and(eq(reservations.id, bill.advanceReservationId), eq(reservations.venueId, bill.venueId)),
    )
  return row?.payment ?? null
}

/** One part of a bill's line refund that went back to the booking's prepayment (D181). */
export interface AdvanceLineRefund extends RefundResultRow {
  /** The bill whose line it refunds. */
  readonly billPaymentId: string
  readonly answeredAt: Date | null
  readonly answeredBy: string | null
  /** The prepayment it went back to: the row's own payment. */
  readonly paymentId: string
  readonly refundId: string
  readonly position: number
  readonly holdId: null
  readonly amountMinor: number
  /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
  readonly waitsForAccess: boolean
  readonly actor: string
}

/**
 * The parts of these bills' line refunds that went back to a booking's prepayment, oldest first:
 * the guest's bill and the staff's payment sheet read them with the bill's own rows, so a line
 * reads "refunded" only once every part is (D72).
 */
export async function advanceLineRefunds(
  tx: Readable,
  billIds: readonly string[],
): Promise<readonly AdvanceLineRefund[]> {
  if (billIds.length === 0) return []
  const prepayment = alias(payments, 'refund_prepayment')
  const rows = await tx
    .select({
      billPaymentId: advanceBill.id,
      paymentId: paymentRefunds.paymentId,
      refundId: paymentRefunds.id,
      position: paymentRefunds.linePosition,
      amountMinor: paymentRefunds.amountMinor,
      ...refundAnswerColumns,
      waitsForAccess: refundWaitsForAccessSql,
      actor: paymentRefunds.actor,
    })
    .from(advanceBill)
    .innerJoin(
      prepayment,
      and(
        eq(prepayment.kind, 'prepayment'),
        eq(prepayment.venueId, advanceBill.venueId),
        eq(prepayment.reservationId, advanceBill.advanceReservationId),
      ),
    )
    .innerJoin(
      paymentRefunds,
      and(eq(paymentRefunds.paymentId, prepayment.id), eq(paymentRefunds.origin, 'line')),
    )
    .where(and(inArray(advanceBill.id, [...billIds]), advanceHeld(advanceBill)))
    .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
  return rows.flatMap((row) =>
    row.position === null ? [] : [{ ...row, position: row.position, holdId: null }],
  )
}

/**
 * The bill a refund row is of, as SQL over `payment_refunds`: a prepayment's line refund is of the
 * bill that holds its advance (D181), any other row of its own payment. The night's alarm counts a
 * line once by it, however many payments its refund went back to.
 */
export const refundBillIdSql = sql<string>`coalesce((select b.id from ${payments} p
    join ${payments} b on b.venue_id = p.venue_id and b.advance_reservation_id = p.reservation_id
      and ${advanceHeld(refundedBill)}
    where p.id = ${paymentRefunds.paymentId} and p.kind = 'prepayment'
      and ${paymentRefunds.origin} = 'line' limit 1), ${paymentRefunds.paymentId})`
