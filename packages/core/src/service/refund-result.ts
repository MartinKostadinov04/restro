// What is known about how a refund of Restro's own ended (#1290, D214). Three voices, kept apart: the
// provider's (`confirmed_at`, and `failed_at` it said itself), Restro's own "it isn't known"
// (`unknown_at`), and a person's answer to it (`answer`). The provider's word always wins; a person's
// answer never becomes it. One place, for the lists, the sheet, the bill, the guest and the job.
// Pure, with the SQL twins the lists need.

import { paymentRefunds } from '@restro/db'
import { type SQL, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

/** What a person can record about a refund whose result isn't known. */
export const REFUND_ANSWERS = ['refunded', 'not_refunded'] as const
export type RefundAnswer = (typeof REFUND_ANSWERS)[number]

/** A refund's row, as this rule reads it. */
export interface RefundResultRow {
  readonly providerRefundRef?: string | null
  readonly failedAt: Date | null
  readonly confirmedAt: Date | null
  readonly unknownAt: Date | null
  readonly answer: string | null
}

/** What {@link RefundResultRow} needs of a refund row, for a select. *Backend*: it holds its id there. */
export const refundResultColumns = {
  providerRefundRef: paymentRefunds.providerRefundRef,
  failedAt: paymentRefunds.failedAt,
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
 * True while nobody knows whether the refund went through: Restro recorded that, no person answered,
 * and the provider has said nothing since. Nothing sends such a refund again, and it stands in the
 * way of a second one (`failed_at` is null).
 */
export function refundNotKnown(row: RefundResultRow): boolean {
  return (
    row.unknownAt !== null &&
    row.answer === null &&
    row.failedAt === null &&
    row.confirmedAt === null &&
    (row.providerRefundRef ?? null) === null
  )
}

/** The person's answer that stands, or null: none given, or the provider's word came since. */
export function standingAnswer(row: RefundResultRow): RefundAnswer | null {
  if (row.confirmedAt !== null) return null
  if (row.answer === 'refunded' && row.failedAt === null) return 'refunded'
  if (row.answer === 'not_refunded' && row.failedAt !== null) return 'not_refunded'
  return null
}

/** True while the refund is still Restro's to send or to read back: no end of any kind is recorded. */
export function refundUnderWay(row: RefundResultRow): boolean {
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
  and ${paymentRefunds.confirmedAt} is null and ${paymentRefunds.providerRefundRef} is null)`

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
 * never named the refund: no call is made for it, and it keeps nothing waiting.
 */
export const refundGivenUpSql: SQL<boolean> = sql<boolean>`(${paymentRefunds.unknownAt} is not null
  and ${paymentRefunds.providerRefundRef} is null)`

/**
 * Everything the card was charged is refunded, by what the provider's reads recorded (#1388). One
 * rule for the night's list and for every line a guest reads. A refund asked for, under way, failed
 * or in part is not in `refunded_minor`, or does not reach what was captured.
 */
export function refundedInFull(row: {
  readonly capturedMinor?: number | null
  readonly refundedMinor?: number
}): boolean {
  const captured = row.capturedMinor ?? null
  return captured !== null && captured > 0 && (row.refundedMinor ?? 0) >= captured
}
