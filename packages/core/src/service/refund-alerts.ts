// What a provider's reading says about a refund that somebody has to look at (#1412): the refund
// failed after the provider had listed it, and the same money was refunded twice. The people who see
// a refund that failed among their to-dos are told by push (`alert-rules.ts`). The caller holds the
// locks of the payment and of its alerts of both kinds (`lockRoute`, `lockRefundRoute`).

import { alerts, paymentRefunds } from '@restro/db'
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { newId } from '../ids'
import { closeAlertRows } from './alert-rows'
import {
  alertPermission,
  PAYMENT_REFUND_FAILED_KIND,
  type PAYMENT_REFUND_HELD_KIND,
  PAYMENT_REFUND_TWICE_KIND,
} from './alert-rules'
import type { ServiceTx } from './definition'
import type { RefundPayment } from './payment-refunds'
import { refundStillOwed } from './payment-todos'

/** The alerts about one refund of a payment that the venue's own people are told of by push. */
type RefundAlertKind =
  | typeof PAYMENT_REFUND_HELD_KIND
  | typeof PAYMENT_REFUND_FAILED_KIND
  | typeof PAYMENT_REFUND_TWICE_KIND

/** Raises an alert about one refund of a payment: the place, and no amount. */
export async function raiseRefundAlert(
  stx: ServiceTx,
  kind: RefundAlertKind,
  payment: RefundPayment,
  refundId: string,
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
      refundId,
      tableId: payment.tableId,
      ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
      ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
      providerKind: payment.providerKind,
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
}

/** The alerts of a kind about a payment's refunds, open and closed. */
async function toldOf(
  stx: ServiceTx,
  kind: RefundAlertKind,
  paymentId: string,
): Promise<readonly { id: string; refundId: string | null; open: boolean }[]> {
  return stx.tx
    .select({
      id: alerts.id,
      refundId: sql<string | null>`${alerts.details} ->> 'refundId'`,
      open: sql<boolean>`${alerts.doneAt} is null`,
    })
    .from(alerts)
    .where(
      and(eq(alerts.venueId, stx.venueId), eq(alerts.kind, kind), eq(alerts.subjectId, paymentId)),
    )
}

/**
 * The alert that a refund failed afterwards, kept to what is true now: an open one closes once
 * another refund of the same money is made, under way or not known (`refundStillOwed`). Where a
 * refund failed just now and the guest still has to get its money, that is told once: about the failed
 * one, or about an earlier one it had spoken for, unless the alert of that one is open.
 */
export async function settleFailedAlerts(
  stx: ServiceTx,
  payment: Pick<RefundPayment, 'id'>,
  failed?: {
    readonly payment: RefundPayment
    readonly row: typeof paymentRefunds.$inferSelect
  },
): Promise<void> {
  const told = (await toldOf(stx, PAYMENT_REFUND_FAILED_KIND, payment.id)).filter((a) => a.open)
  if (told.length === 0 && failed === undefined) return
  const owed = await stx.tx
    .select({
      id: paymentRefunds.id,
      linePosition: paymentRefunds.linePosition,
      holdId: paymentRefunds.holdId,
      amountMinor: paymentRefunds.amountMinor,
      seenAt: paymentRefunds.seenAt,
    })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.paymentId, payment.id), refundStillOwed))
    .orderBy(desc(paymentRefunds.seenAt), desc(paymentRefunds.id))
  await closeAlertRows(
    stx,
    told.filter((alert) => !owed.some((refund) => refund.id === alert.refundId)),
  )
  if (failed === undefined) return
  const { row } = failed
  const ofCard = owed.filter((refund) => refund.holdId === row.holdId)
  const refund =
    ofCard.find((other) => other.id === row.id) ??
    ofCard.find((other) => other.linePosition === row.linePosition) ??
    // One of no line may have spoken for any earlier one it was enough for, as `refundStillOwed` says.
    ofCard.find(
      (other) =>
        (other.linePosition === null || row.linePosition === null) &&
        other.seenAt <= row.seenAt &&
        other.amountMinor <= row.amountMinor,
    )
  if (refund === undefined || told.some((alert) => alert.refundId === refund.id)) return
  await raiseRefundAlert(stx, PAYMENT_REFUND_FAILED_KIND, failed.payment, refund.id)
}

/**
 * The same money refunded twice: the provider lists as made a refund that counts as failed here, and
 * another refund of the same line and card was read back as made too. Told once per refund, for good;
 * an alert still open closes where a later list no longer says so. `listed` are the refunds of this
 * reading that count as failed here, by what the provider now says of each.
 */
export async function settleTwiceAlerts(
  stx: ServiceTx,
  payment: RefundPayment,
  listed: readonly { readonly refundId: string; readonly made: boolean }[],
): Promise<void> {
  if (listed.length === 0) return
  const made = listed.filter((refund) => refund.made).map((refund) => refund.refundId)
  const twice =
    made.length === 0
      ? []
      : await stx.tx
          .select({ id: paymentRefunds.id })
          .from(paymentRefunds)
          .where(
            and(
              inArray(paymentRefunds.id, made),
              isNotNull(paymentRefunds.failedAt),
              // A refund made outside Restro names no line: nothing says which money it gave back.
              sql`exists (select 1 from ${paymentRefunds} r
                where r.payment_id = "payment_refunds"."payment_id"
                  and r.origin = "payment_refunds"."origin" and r.origin <> 'provider'
                  and r.line_position is not distinct from "payment_refunds"."line_position"
                  and r.hold_id is not distinct from "payment_refunds"."hold_id"
                  and r.id <> "payment_refunds"."id" and r.failed_at is null
                  and r.confirmed_at is not null and r.pending_at is null)`,
            ),
          )
  const told = await toldOf(stx, PAYMENT_REFUND_TWICE_KIND, payment.id)
  await closeAlertRows(
    stx,
    told.filter(
      (alert) =>
        alert.open &&
        listed.some((refund) => refund.refundId === alert.refundId) &&
        !twice.some((refund) => refund.id === alert.refundId),
    ),
  )
  for (const { id } of twice) {
    if (told.some((alert) => alert.refundId === id)) continue
    await raiseRefundAlert(stx, PAYMENT_REFUND_TWICE_KIND, payment, id)
  }
}
