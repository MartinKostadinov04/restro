// How a refund's calls are recorded among the payment's steps and read back with its row (#1290). On
// its own, because the refund's commands, the bill's view and the wait's alert all read it.

import { paymentRefunds, paymentSteps } from '@restro/db'
import { sql } from 'drizzle-orm'

/**
 * The step of a refund's call that changed nothing (`payment.refund_sent`): it names the refund by
 * its key and no card, so no reader of a card's steps takes it for one of the hold's.
 */
export const REFUND_LINE_STEP = 'refundLine'

/**
 * The key of a refund's next call. A call refused for access made nothing, and a provider may answer
 * that key with the refusal for ever, so each such refusal moves on to a new one; a call with no
 * answer keeps its key, so the provider makes the refund once.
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

/**
 * True where the refund waits because access is refused: its last call was refused for access. Read
 * with its row, and only for one that is not sent and did not fail.
 */
export const refundWaitsForAccessSql = sql<boolean>`(${paymentRefunds.providerRefundRef} is null
  and ${paymentRefunds.failedAt} is null
  and coalesce((select s.outcome = 'refused' from ${paymentSteps} s
    where ${callsOfRefund} order by s.seq desc limit 1), false))`

/** True where a call of the refund got no answer: it may have been made at the provider. */
export const refundUnansweredSql = sql<boolean>`exists (select 1 from ${paymentSteps} s
  where ${callsOfRefund} and s.outcome = 'unknown')`
