// What is known about how a refund of Restro's own ended (#1290, D214). Three voices, kept apart: the
// provider's (`confirmed_at`, and `failed_at` it said itself), Restro's own "it isn't known"
// (`unknown_at`), and a person's answer to it (`answer`). The provider's word always wins; a person's
// answer never becomes it. One place, for the lists, the sheet, the bill, the guest and the job.
//
// The provider also says "not made yet" (`pending_at`, #1398): it has the refund and holds it, most
// often because the account's balance doesn't cover it. So a payment has two amounts. What was asked
// for or made (`refunded_minor`) decides money: what can still be given back, and every sum. What was
// made (`refundMadeMinor`) is what people are told was refunded. Pure, with the SQL twins the lists
// need.
//
// A refund the provider has may end as not known too (#1412): Restro can't follow it any more. It keeps
// `pending_at`, so its amount stays in `refunded_minor` and nobody gives the same money back twice by
// accident. Of `pending_at` and `unknown_at` the later one stands: a reading that shows it again wins.

import { paymentHolds, paymentRefunds, payments, type ReadTx } from '@restro/db'
import { eq, type SQL, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

import { subtractMinor } from '../money'

/** What a person can record about a refund whose result isn't known. */
export const REFUND_ANSWERS = ['refunded', 'not_refunded'] as const
export type RefundAnswer = (typeof REFUND_ANSWERS)[number]

/** A refund's row, as this rule reads it. */
export interface RefundResultRow {
  readonly providerRefundRef?: string | null
  readonly failedAt: Date | null
  /** When a reading found the provider holding it; null once it is made or has failed. */
  readonly pendingAt: Date | null
  readonly confirmedAt: Date | null
  readonly unknownAt: Date | null
  readonly answer: string | null
}

/** What {@link RefundResultRow} needs of a refund row, for a select. *Backend*: it holds its id there. */
export const refundResultColumns = {
  providerRefundRef: paymentRefunds.providerRefundRef,
  failedAt: paymentRefunds.failedAt,
  pendingAt: paymentRefunds.pendingAt,
  confirmedAt: paymentRefunds.confirmedAt,
  unknownAt: paymentRefunds.unknownAt,
  answer: paymentRefunds.answer,
} as const

/** {@link refundResultColumns} with who answered and when, for the reads that show it. *Backend*. */
export const refundAnswerColumns = {
  ...refundResultColumns,
  answeredAt: paymentRefunds.answeredAt,
  answeredBy: paymentRefunds.answeredBy,
} as const

/**
 * True while the provider holds the refund: asked for, and neither made nor failed by the last
 * reading (#1398), and Restro can still follow it (#1412). `confirmed_at` beside it is not read: the
 * app before migration 0108 writes one for a refund that is held.
 */
export function refundHeld(
  row: Pick<RefundResultRow, 'pendingAt' | 'failedAt' | 'unknownAt'>,
): boolean {
  return (
    row.pendingAt !== null &&
    row.failedAt === null &&
    (row.unknownAt === null || row.unknownAt < row.pendingAt)
  )
}

/** `refundHeld` in SQL. */
export const refundHeldSql: SQL<boolean> = sql<boolean>`(${paymentRefunds.pendingAt} is not null
  and ${paymentRefunds.failedAt} is null
  and (${paymentRefunds.unknownAt} is null
    or ${paymentRefunds.unknownAt} < ${paymentRefunds.pendingAt}))`

/**
 * True where the refund's amount is in `refunded_minor` although nothing says that it was made: the
 * provider holds it, or held it until Restro could not follow it any more. It decides money only.
 */
export function refundCounted(row: Pick<RefundResultRow, 'pendingAt' | 'failedAt'>): boolean {
  return row.pendingAt !== null && row.failedAt === null
}

/**
 * A refund made outside Restro that the provider still holds: no money moved yet, so no storno is asked
 * for. One of Restro's own isn't: its storno is asked for with the line, held or not.
 */
export const heldOutsideSql: SQL<boolean> = sql<boolean>`(${paymentRefunds.origin} = 'provider'
  and ${refundHeldSql})`

/**
 * True while nobody knows whether the refund went through: Restro recorded that, no person answered,
 * and the provider has said nothing since. Nothing sends such a refund again, and it stands in the
 * way of a second one (`failed_at` is null, and its amount stays asked for). One that the provider
 * named only after that is under way again, until it is read back.
 */
export function refundNotKnown(row: RefundResultRow): boolean {
  return (
    row.unknownAt !== null &&
    row.answer === null &&
    row.failedAt === null &&
    row.confirmedAt === null &&
    ((row.providerRefundRef ?? null) === null ||
      (row.pendingAt !== null && row.unknownAt >= row.pendingAt))
  )
}

/** The person's answer that stands, or null: none given, or the provider's word came since. */
export function standingAnswer(row: RefundResultRow): RefundAnswer | null {
  if (row.confirmedAt !== null || refundHeld(row)) return null
  if (row.answer === 'refunded' && row.failedAt === null) return 'refunded'
  if (row.answer === 'not_refunded' && row.failedAt !== null) return 'not_refunded'
  return null
}

/**
 * True while the refund is still Restro's to send or to read back: no end of any kind is recorded. One
 * the provider holds is under way until it says how it ended.
 */
export function refundUnderWay(row: RefundResultRow): boolean {
  if (refundHeld(row)) return true
  return (
    row.failedAt === null &&
    row.confirmedAt === null &&
    standingAnswer(row) === null &&
    !refundNotKnown(row)
  )
}

/** `refundNotKnown` in SQL. */
export const refundNotKnownSql: SQL<boolean> = sql<boolean>`(${paymentRefunds.unknownAt} is not null
  and ${paymentRefunds.answer} is null and ${paymentRefunds.failedAt} is null
  and ${paymentRefunds.confirmedAt} is null and (${paymentRefunds.providerRefundRef} is null
    or coalesce(${paymentRefunds.unknownAt} >= ${paymentRefunds.pendingAt}, false)))`

/**
 * A person's "It wasn't refunded" that stands (`standingAnswer`), in SQL. A query that reads a
 * second refund beside the first passes that one's columns.
 */
export const refundSaidNotMadeSql = (
  refund: Record<'answer' | 'failedAt' | 'confirmedAt', AnyPgColumn> = paymentRefunds,
): SQL<boolean> => sql<boolean>`(${refund.answer} is not distinct from 'not_refunded'
  and ${refund.failedAt} is not null and ${refund.confirmedAt} is null)`

/**
 * True where Restro gave up on ever knowing by itself, whatever a person answered, and the provider
 * said nothing of the refund since: no call is made for it, and it keeps nothing waiting.
 */
export const refundGivenUpSql: SQL<boolean> = sql<boolean>`(${paymentRefunds.unknownAt} is not null
  and (${paymentRefunds.providerRefundRef} is null
    or coalesce(${paymentRefunds.unknownAt} >= ${paymentRefunds.pendingAt}, false)))`

/** `refundCounted` of a refund `r`, less one that a person recorded as refunded (#1412). */
const notMadeSql = sql`(r.pending_at is not null and r.failed_at is null
  and not (r.answer is not distinct from 'refunded' and r.unknown_at >= r.pending_at))`

/**
 * What a payment's `refunded_minor` counts and nobody was told is made, for a select from `payments`
 * (the table under its own name): what the provider holds, and what ended as not known. A card whose
 * money is no part of what the payment took (`observeCard`) is left out there, so its refund is left
 * out here.
 */
export const refundsHeldSql: SQL<number> = sql<number>`coalesce((select sum(r.amount_minor)
  from ${paymentRefunds} r left join ${paymentHolds} h on h.id = r.hold_id
  where r.payment_id = "payments"."id" and ${notMadeSql}
    and (h.id is null or h.state <> 'captured' or h.reason is null)), 0)::int`

/** What of `refundsHeldSql` nobody knows the end of (#1412): it is not on its way either. */
export const refundsNotKnownSql: SQL<number> = sql<number>`coalesce((select sum(r.amount_minor)
  from ${paymentRefunds} r where r.payment_id = "payments"."id" and r.failed_at is null
    and r.confirmed_at is null and r.answer is null and r.unknown_at >= r.pending_at), 0)::int`

/** `refundsHeldSql` of one card's `refunded_minor`, for a select from `payment_holds`. */
export const cardRefundsHeldSql: SQL<number> = sql<number>`coalesce((select sum(r.amount_minor)
  from ${paymentRefunds} r where r.hold_id = "payment_holds"."id" and ${notMadeSql}), 0)::int`

/** `refundsHeldSql` of one payment. */
export async function refundsHeldOf(
  tx: Pick<ReadTx, 'select'>,
  paymentId: string,
): Promise<number> {
  const [row] = await tx
    .select({ heldMinor: refundsHeldSql })
    .from(payments)
    .where(eq(payments.id, paymentId))
  return row?.heldMinor ?? 0
}

/**
 * Whether another refund of Restro's own of the same money (the payment, line and card) was made, is
 * under way or isn't known (#1412), for a select that joins it to others. While it is, no list says
 * that the guest still has to get this one's money back.
 */
export const refundAskedAgainSql: SQL<boolean> = sql<boolean>`("payment_refunds"."origin" <> 'provider'
  and exists (select 1 from ${paymentRefunds} r
    where r.payment_id = "payment_refunds"."payment_id" and r.origin = "payment_refunds"."origin"
      and r.line_position is not distinct from "payment_refunds"."line_position"
      and r.hold_id is not distinct from "payment_refunds"."hold_id"
      and r.id <> "payment_refunds"."id" and r.failed_at is null))`

/** A payment's or a card's refunded total, with what the provider holds of it. */
export interface RefundedRow {
  readonly refundedMinor: number
  /** `refundsHeldSql`, or `cardRefundsHeldSql` for a card. */
  readonly heldMinor: number
}

/**
 * What was made of the refunds of a payment or card: what people are told was refunded (#1398). Never
 * used to decide money. A refund recorded before the rows had the provider's id counts as made.
 */
export function refundMadeMinor(row: RefundedRow): number {
  return row.refundedMinor > row.heldMinor ? subtractMinor(row.refundedMinor, row.heldMinor) : 0
}

/**
 * Everything the card was charged was given back, and nothing of it is held (#1388, #1398): one rule
 * for the night's list and for every line a guest reads.
 */
export function refundMadeInFull(
  row: RefundedRow & { readonly capturedMinor: number | null },
): boolean {
  return refundedInFull({ ...row, refundedMinor: refundMadeMinor(row) })
}

/**
 * Everything the card was charged is refunded or asked to be, by what the provider's reads recorded
 * (#1388): it decides money. What people are told is `refundMadeInFull`. A refund the
 * provider holds is in `refunded_minor`; one it never had, or that failed, is not.
 */
export function refundedInFull(row: {
  readonly capturedMinor?: number | null
  readonly refundedMinor?: number
}): boolean {
  const captured = row.capturedMinor ?? null
  return captured !== null && captured > 0 && (row.refundedMinor ?? 0) >= captured
}
