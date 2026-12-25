// How a refund's calls are recorded among the payment's steps and read back with its row (#1290). On
// its own, because the refund's commands, the bill's view and the wait's alert all read it.

import { alerts, paymentRefunds, paymentSteps } from '@restro/db'
import { and, eq, gte, isNull, or, type SQL, sql } from 'drizzle-orm'

import { type PAYMENT_ACCESS_WAITING_KIND, PAYMENT_STUCK_KIND } from './alert-rules'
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

/** What `details.step` says on an alert about a refund that waits, whatever its kind. */
export const STUCK_REFUND_STEP = 'refund'

/** What an alert to Restro's team about a payment is about: its refunds, or the payment itself. */
export type ToldAbout = 'refund' | 'payment'

/**
 * True where Restro's team was already told of a wait that began at `since`: by an alert of the kind
 * that is still open, or by one raised since then, done or not. One that was done before this wait
 * began says nothing about it. An alert about the payment's refunds and one about the payment itself
 * (its capture or its release, and any alert that names no step) never silence each other. The caller
 * holds the alert's place.
 */
export async function toldOfWait(
  stx: ServiceTx,
  paymentId: string,
  kind: typeof PAYMENT_ACCESS_WAITING_KIND | typeof PAYMENT_STUCK_KIND,
  about: ToldAbout,
  since: Date,
): Promise<boolean> {
  return alertRaised(
    stx,
    paymentId,
    kind,
    about,
    or(isNull(alerts.doneAt), gte(alerts.raisedAt, since)),
  )
}

/**
 * True where Restro's team was ever told, once and for all (done or not), that the payment itself is
 * not moving on (`payment_stuck`). A refund's own alert is not that. The caller holds the alert's
 * place.
 */
export async function toldStuck(stx: ServiceTx, paymentId: string): Promise<boolean> {
  return alertRaised(stx, paymentId, PAYMENT_STUCK_KIND, 'payment')
}

async function alertRaised(
  stx: ServiceTx,
  paymentId: string,
  kind: typeof PAYMENT_ACCESS_WAITING_KIND | typeof PAYMENT_STUCK_KIND,
  about: ToldAbout,
  counts?: SQL,
): Promise<boolean> {
  const ofRefund = sql`${alerts.details}->>'step' is not distinct from ${STUCK_REFUND_STEP}`
  const [told] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, kind),
        eq(alerts.subjectId, paymentId),
        about === 'refund' ? ofRefund : sql`not (${ofRefund})`,
        counts,
      ),
    )
    .limit(1)
  return told !== undefined
}
