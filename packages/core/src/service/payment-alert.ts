// The one writer of an alert about a payment: what it keeps for the staff who answer it, and its line
// in the Log. Who is asked, and when, is the alert's kind's own (`alert-rules.ts`).

import { alerts, type payments, sentOrders } from '@restro/db'
import { eq, sql } from 'drizzle-orm'

import { newId } from '../ids'
import { alertPermission, type REFUND_ALERT_KINDS } from './alert-rules'
import type { ServiceTx } from './definition'
import { ALERT_SAID } from './log'

/** What an alert keeps besides the payment's own facts. */
export type AlertMore = Readonly<Record<string, string | number | boolean>>

/** Raises one alert of `kind` about the payment. Whether one is due is the caller's to know. */
export async function insertPaymentAlert(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  kind: string,
  more: AlertMore = {},
): Promise<void> {
  // A pay-first sent order's order, as staff know it by its short reference (Tonight's meta line).
  const reference = await referenceOf(stx, payment.sentOrderId)
  await stx.tx.insert(alerts).values({
    id: newId('al'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId: payment.id,
    permission: alertPermission(kind, 'venue'),
    // What staff need at the till: the table and the amounts. Never a POS id or a guest's data.
    // Until when the hold may be captured: a question is reminded again as it runs out (#112).
    details: {
      paymentId: payment.id,
      tableId: payment.tableId,
      amountMinor: payment.amountMinor,
      tipMinor: payment.tipMinor,
      currency: payment.currency,
      captureBefore: payment.captureBefore?.toISOString() ?? null,
      ...(reference === null ? {} : { reference }),
      ...more,
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    ...(payment.tableId === null ? {} : { tableId: payment.tableId }),
    ...(payment.sittingId === null ? {} : { sittingId: payment.sittingId }),
    reason: kind,
    details: saidOf(more),
  })
}

/** The alerts that a provider's reading raises about one refund of a payment (`refund-alerts.ts`). */
export type RefundAlertKind = (typeof REFUND_ALERT_KINDS)[number]

/**
 * Raises an alert about one refund of a payment: the place, and no amount. `of`: what tells the refund
 * from the payment's others, its row's id where Restro has one.
 */
export async function raiseRefundAlert(
  stx: ServiceTx,
  kind: RefundAlertKind,
  payment: typeof payments.$inferSelect,
  of: Readonly<Record<string, string | number>>,
): Promise<void> {
  await stx.tx.insert(alerts).values({
    id: newId('al'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId: payment.id,
    permission: alertPermission(kind, 'venue'),
    details: {
      paymentId: payment.id,
      ...of,
      tableId: payment.tableId,
      ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
      ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
      providerKind: payment.providerKind,
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
}

/** What changes an alert's words, kept on the Log's line so that its title says the same (#1290). */
function saidOf(more: AlertMore): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(more).filter(([key]) => (ALERT_SAID as readonly string[]).includes(key)),
  )
}

/** The reference of a payment's sent order (a pay-first sent order), or null. */
async function referenceOf(stx: ServiceTx, sentOrderId: string | null): Promise<string | null> {
  if (sentOrderId === null) return null
  const [order] = await stx.tx
    .select({ reference: sentOrders.reference })
    .from(sentOrders)
    .where(eq(sentOrders.id, sentOrderId))
  return order?.reference ?? null
}
