// How a refund's calls are recorded among the payment's steps and read back with its row (#1290). On
// its own, because the refund's commands, the bill's view and the wait's alert all read it.

import { alerts, paymentRefunds, paymentSteps } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import { PAYMENT_STUCK_KIND } from './alert-rules'
import type { ServiceTx } from './definition'

/**
 * The step of a refund's calls (`payment.refund_sent`): one `attempting` row before the first, then
 * the calls that left the refund to be sent. It names the refund by its key and no card, so no reader
 * of a card's steps takes it for one of the hold's.
 */
export const REFUND_LINE_STEP = 'refundLine'

/**
 * The key of a refund's next call. A provider may answer a key it refused for access with that refusal
 * for ever, so each such refusal moves on to a new one. A call with no answer keeps its key: while the
 * provider remembers the key it makes the refund once. It may forget a key after a day, so after any
 * earlier attempt the provider's refunds are read before the next call, whatever its key
 * (`PendingRefund.readFirst`).
 */
export function refundKey(refundId: string, accessRefusals: number): string {
  return accessRefusals === 0 ? refundId : `${refundId}:${accessRefusals + 1}`
}

/**
 * The steps of one refund's calls, by the key each carries. For a select that joins, so that
 * drizzle names the refund's table before its columns.
 */
const callsOfRefund = sql`s.payment_id = ${paymentRefunds.paymentId}
  and s.step = ${REFUND_LINE_STEP}
  and split_part(s.idempotency_key, ':', 1) = ${paymentRefunds.id}`

/** How many of a refund's calls were refused for access (`refundKey`), read with its row. */
export const refundAccessRefusalsSql = sql<number>`(select count(*)::int from ${paymentSteps} s
  where ${callsOfRefund} and s.outcome = 'refused')`

/** True once a call of the refund was begun, also one that never got to say how it ended. */
export const refundAttemptedSql = sql<boolean>`exists(select 1 from ${paymentSteps} s
  where ${callsOfRefund})`

/**
 * True where the refund waits because access is refused: its last call was refused for access. Read
 * with its row, and only for one that is not sent and did not fail.
 */
export const refundWaitsForAccessSql = sql<boolean>`(${paymentRefunds.providerRefundRef} is null
  and ${paymentRefunds.failedAt} is null
  and coalesce((select s.outcome = 'refused' from ${paymentSteps} s
    where ${callsOfRefund} order by s.seq desc limit 1), false))`

/** What `details.step` says on a `payment_stuck` alert about a refund with no answer. */
export const STUCK_REFUND_STEP = 'refund'

/**
 * True where Restro's team was already told, once and for all (done or not), that the payment is not
 * moving on: about its refund, or about the payment itself. Both are `payment_stuck`, and neither
 * may silence the other. The caller holds the alert's place.
 */
export async function toldStuck(
  stx: ServiceTx,
  paymentId: string,
  about: 'refund' | 'payment',
): Promise<boolean> {
  const ofRefund = sql`${alerts.details}->>'step' is not distinct from ${STUCK_REFUND_STEP}`
  const [told] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_STUCK_KIND),
        eq(alerts.subjectId, paymentId),
        about === 'refund' ? ofRefund : sql`not (${ofRefund})`,
      ),
    )
    .limit(1)
  return told !== undefined
}
