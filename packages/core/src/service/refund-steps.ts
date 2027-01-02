// How a refund's calls are recorded among the payment's steps and read back with its row (#1290). On
// its own, because the refund's commands, the bill's view and the wait's alert all read it.

import { alerts, logEntries, paymentRefunds, paymentSteps } from '@restro/db'
import { and, eq, gte, isNull, or, type SQL, sql } from 'drizzle-orm'

import {
  type PAYMENT_ACCESS_WAITING_KIND,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_STUCK_KIND,
} from './alert-rules'
import type { ServiceTx } from './definition'

/**
 * The step of a refund's calls (`payment.refund_sent`): one `attempting` row before the first and
 * before each that follows a refusal, then the calls that left the refund to be sent. It names the
 * refund by its key and no card, so no reader of a card's steps takes it for one of the hold's.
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
 * True where a call of the refund was begun and the provider did not refuse it: it may have made the
 * refund. Not `refundResultOpen`, which also takes a refund for open that only waited for a reading
 * (`unknown`) and was never called.
 */
export const refundCallOpenSql = sql<boolean>`coalesce((select s.outcome = 'attempting'
  from ${paymentSteps} s where ${callsOfRefund} and s.outcome <> 'unknown'
  order by s.seq desc limit 1), false)`

/**
 * The earlier refunds of the same line and card (the scope of `askedAgain`) that ended with nobody
 * knowing whether they went through, read with a later one's row.
 */
export const earlierUnknownSql = sql<string[]>`array(select r.id from ${paymentRefunds} r
  where r.payment_id = ${paymentRefunds.paymentId} and r.origin = ${paymentRefunds.origin}
    and r.line_position is not distinct from ${paymentRefunds.linePosition}
    and r.hold_id is not distinct from ${paymentRefunds.holdId}
    and r.id <> ${paymentRefunds.id} and r.unknown_at is not null)`

/**
 * True where the refund waits because access is refused: its last call was refused for access. Read
 * with its row, and only for one that is not sent and did not fail.
 */
export const refundWaitsForAccessSql = sql<boolean>`(${paymentRefunds.providerRefundRef} is null
  and ${paymentRefunds.failedAt} is null and ${paymentRefunds.unknownAt} is null
  and coalesce((select s.outcome = 'refused' from ${paymentSteps} s
    where ${callsOfRefund} and s.outcome <> 'attempting' order by s.seq desc limit 1), false))`

/** How often access may refuse a refund before it is asked less often. */
const REFUSALS_BEFORE_REST = 30

/** How long such a refund rests after a refusal. */
const REFUSED_REFUND_REST_MS = 15 * 60_000

/**
 * True where a refund rests: access was refused at its last call and at more than thirty in all, and
 * the last refusal is under a quarter of an hour old. Each refusal is a step on record, because the
 * next call's key counts them (`refundKey`), so a refund that waits for days leaves fewer of them only
 * by asking less often. Nothing is known to be under way: what the last call said is "no".
 */
export const refundRestsSql = sql<boolean>`(${refundWaitsForAccessSql}
  and (select count(*) > ${REFUSALS_BEFORE_REST}
      and max(s.at) > now() - ${REFUSED_REFUND_REST_MS} * interval '1 millisecond'
    from ${paymentSteps} s where ${callsOfRefund} and s.outcome = 'refused'))`

/** How long after it was sent a refund may stay unread before Restro's team is told. */
export const REFUND_UNREAD_ALERT_MS = 24 * 60 * 60_000

/**
 * When the provider said it made the refund: the Log's own line of it (`payment.refund_sent`), which
 * no later reading, failed or not, moves and a restart does not lose. Without one, the last call on
 * record, else when it was asked for: both are earlier.
 */
export const refundSentAtSql = sql<Date>`coalesce(
  (select min(l.at) from ${logEntries} l where l.payment_id = ${paymentRefunds.paymentId}
    and l.kind = 'payment.refund_sent' and l.to_state = 'sent'
    and l.details->>'refundId' = ${paymentRefunds.id}),
  (select max(s.at) from ${paymentSteps} s where ${callsOfRefund}),
  ${paymentRefunds.seenAt})`

/** What `details.step` says on the alert about a sent refund that was never read back. */
export const UNREAD_REFUND_STEP = 'refundRead'

/**
 * True where a refund was sent a day ago or more, is not read back, and Restro's team was never told
 * of it, by an alert open or done: they are told once per refund. One the provider holds (#1398) was
 * read back: the venue is told of it instead (`refundHeldUntoldSql`).
 */
export const refundUnreadUntoldSql = sql<boolean>`(case
  when ${paymentRefunds.providerRefundRef} is null or ${paymentRefunds.failedAt} is not null
    or ${paymentRefunds.confirmedAt} is not null or ${paymentRefunds.pendingAt} is not null
    then false
  when ${refundSentAtSql} > now() - ${REFUND_UNREAD_ALERT_MS} * interval '1 millisecond' then false
  else not exists(select 1 from ${alerts} a
    where a.venue_id = ${paymentRefunds.venueId} and a.kind = ${PAYMENT_STUCK_KIND}
      and a.subject_id = ${paymentRefunds.paymentId}
      and a.details->>'step' = ${UNREAD_REFUND_STEP}
      and a.details->>'refundId' = ${paymentRefunds.id}) end)`

/**
 * A refund's columns under the table's full name, for a sub-select: in a select from this one table
 * Drizzle writes a column bare, which inside the sub-select is the sub-select's own column.
 */
const OF_REFUND = {
  id: sql.raw('"restro"."payment_refunds"."id"'),
  venueId: sql.raw('"restro"."payment_refunds"."venue_id"'),
  paymentId: sql.raw('"restro"."payment_refunds"."payment_id"'),
}

/** How long a refund may be held by the provider before the venue is told (#1398). */
export const REFUND_HELD_ALERT_MS = 24 * 60 * 60_000

/** True where the provider has held a refund for a day or more, and the venue was never told of it. */
export const refundHeldUntoldSql = sql<boolean>`(case
  when ${paymentRefunds.pendingAt} is null or ${paymentRefunds.failedAt} is not null then false
  when ${paymentRefunds.pendingAt} > now() - ${REFUND_HELD_ALERT_MS} * interval '1 millisecond'
    then false
  else not exists(select 1 from ${alerts} a
    where a.venue_id = ${OF_REFUND.venueId} and a.kind = ${PAYMENT_REFUND_HELD_KIND}
      and a.subject_id = ${OF_REFUND.paymentId}
      and a.details->>'refundId' = ${OF_REFUND.id}) end)`

/**
 * Restro's own record that the provider's complete list of a card's refunds no longer holds one it
 * held (#1398), under the refund's id as the key: the refund is not read again. No call, and no answer
 * to whether it was made.
 */
export const REFUND_NOT_LISTED_STEP = 'refundNotListed'

/** True where the provider's list no longer held a refund it holds on our record. */
export const refundNotListedSql = sql<boolean>`exists(select 1 from ${paymentSteps} s
  where s.payment_id = ${OF_REFUND.paymentId} and s.step = ${REFUND_NOT_LISTED_STEP}
    and s.idempotency_key = ${OF_REFUND.id})`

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
  const step = sql`${alerts.details}->>'step'`
  // A sent refund nobody read back is a third matter: it silences neither, and neither silences it.
  const isAbout =
    about === 'refund'
      ? sql`${step} = ${STUCK_REFUND_STEP}`
      : sql`coalesce(${step}, '') not in (${STUCK_REFUND_STEP}, ${UNREAD_REFUND_STEP})`
  const [told] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, kind),
        eq(alerts.subjectId, paymentId),
        isAbout,
        counts,
      ),
    )
    .limit(1)
  return told !== undefined
}
