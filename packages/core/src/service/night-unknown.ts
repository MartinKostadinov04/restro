// The payments nobody knows the end of (`outcome_unknown`, D213), as the end of the night lists them
// under "To fix": a table's payment, a group payment (one line) and a song request's payment. Read
// from the payment's state alone. No alert, no answer to one and no day's close takes a payment off
// this list: it is the only place a person finds it, until closing by hand exists (#1290, part 3).
//
// With them, on the end of its own night, each table's payment that ended not charged and still
// marks its table (`lockedLook`), until its items are back.
//
// A booking's prepayment can end so too (`prepayment.account_gone`, D214) and is not listed here: its
// booking says it, and there the money found is recorded.

import {
  paymentHolds,
  payments,
  type ReadTx,
  songRequests,
  songs,
  TABLE_PAYMENT_KINDS,
  venueTables,
} from '@restro/db'
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'

import { cardChargedSql, type LockedLook, lockedLook } from './payment-look'
import { paymentNumberOf } from './payment-number'
import { type PaymentSong, songColumns, songOf } from './payment-song'

/** The most payments one read returns. */
const MAX_ROWS = 2000

/** One payment nobody knows the end of, or (`locked`) one not charged that still marks its table. */
export interface NightUnknownPayment {
  readonly paymentId: string
  readonly paymentNumber: string
  /** The table's name or number; empty for a song request's payment, which has no table. */
  readonly table: string
  readonly numbered: boolean
  /** The song request whose payment this is; null for a table's. */
  readonly song: PaymentSong | null
  /**
   * A group payment only: how many of its cards have no known end, of the cards the guests gave.
   * Null for one card, and where every card is unknown.
   */
  readonly cards: { readonly unknown: number; readonly total: number } | null
  /** The service day of a payment from an earlier night, on today's page; else null. */
  readonly earlier: string | null
  /** Set where the end is known: what its mark says of it. */
  readonly locked?: LockedLook
}

/**
 * The day's payments with an unknown end, on today's page every earlier night's too; and the day's
 * own that still mark their table.
 */
export async function readUnknownPayments(
  tx: ReadTx,
  venueId: string,
  day: string,
  today: string,
): Promise<readonly NightUnknownPayment[]> {
  const rows = await tx
    .select({
      id: payments.id,
      serviceDate: payments.serviceDate,
      state: payments.state,
      kind: payments.kind,
      linesBackAt: payments.linesBackAt,
      cardCharged: cardChargedSql,
      tableName: venueTables.name,
      tableNumber: venueTables.number,
      ...songColumns,
    })
    .from(payments)
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(songRequests, eq(songRequests.id, payments.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))
    .where(
      and(
        eq(payments.venueId, venueId),
        day === today ? lte(payments.serviceDate, day) : eq(payments.serviceDate, day),
        or(
          and(
            eq(payments.state, 'outcome_unknown'),
            inArray(payments.kind, [...TABLE_PAYMENT_KINDS, 'song_request']),
          ),
          and(
            eq(payments.state, 'not_charged'),
            eq(payments.serviceDate, day),
            inArray(payments.kind, [...TABLE_PAYMENT_KINDS]),
            isNotNull(payments.tableId),
            isNull(payments.linesBackAt),
          ),
        ),
      ),
    )
    .orderBy(asc(payments.serviceDate), asc(payments.createdAt), asc(payments.id))
    .limit(MAX_ROWS)
  if (rows.length === 0) return []
  // A guest who left before giving a card was never a card of the payment: their hold carries no
  // date the provider would drop it by, and it was let go before any capture.
  const cards = await tx
    .select({
      paymentId: paymentHolds.paymentId,
      unknown: sql<string>`count(*) filter (where ${paymentHolds.state} = 'outcome_unknown')`,
      total: sql<string>`count(*) filter (where ${paymentHolds.captureBefore} is not null
        or ${paymentHolds.state} in ('captured', 'capture_failed', 'outcome_unknown'))`,
    })
    .from(paymentHolds)
    .where(
      and(
        eq(paymentHolds.venueId, venueId),
        inArray(
          paymentHolds.paymentId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .groupBy(paymentHolds.paymentId)
  const cardsOf = new Map(
    cards.map((row) => [row.paymentId, { unknown: Number(row.unknown), total: Number(row.total) }]),
  )
  return rows.map((row) => {
    const count = cardsOf.get(row.id)
    const locked =
      row.state === 'not_charged'
        ? lockedLook({ ...row, kind: row.kind === 'pay_first' ? 'order' : 'table' })
        : null
    return {
      paymentId: row.id,
      paymentNumber: paymentNumberOf(row.id),
      table: row.tableName ?? row.tableNumber ?? '',
      numbered: row.tableName === null && row.tableNumber !== null,
      song: songOf(row),
      cards: count !== undefined && count.unknown > 0 && count.unknown < count.total ? count : null,
      earlier: row.serviceDate === day ? null : row.serviceDate,
      ...(locked === null ? {} : { locked }),
    }
  })
}
