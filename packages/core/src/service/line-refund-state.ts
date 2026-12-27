// Where Restro's own refund of one paid line stands (the 11-18 refund decision, 148; #546), from its
// refund rows: one read for the guest's bill and the staff's payment sheet. Pure: no I/O.
//
// A line paid with one card has one refund at a time. A line of a group payment has one refund row
// per card that paid it (`hold_id`), and is "refunded" only once the provider confirmed every card
// (D72: never a local success). On each card the row that stands is its newest one that did not
// fail, else its newest (a failed card whose tries ran out). A line of a bill that used a party's
// prepayment (D181, #683) has its card's part on the bill and the rest on the booking's prepayment
// (`paymentId`): each payment is a card of the line here, so the line is "refunded" only once both
// parts are confirmed.
//
// A line whose cards have all ended, some confirmed and one whose tries ran out, is final too
// (#987 item 2): it reads "did not go through" for that card's part, with what the others got back
// beside it, and staff can send that part again (`payment.refund_line`).
//
// Where nobody knows whether a card's refund went through (#1290, D214), the line reads "not known"
// until a person answers. "It was refunded" counts as gone back, "It wasn't refunded" as one that did
// not go through.

import { addMinor } from '../money'
import type { LineRefundState } from './bill'
import {
  type RefundResultRow,
  refundNotKnown,
  refundUnderWay,
  standingAnswer,
} from './refund-result'

/** Where a line's refund stands as staff see it: what a guest is told, and "nobody knows". */
export type StaffLineRefundState = LineRefundState | 'unknown'

/** One `line` refund row of a line, as the reads need it. */
export interface LineRefundRow extends RefundResultRow {
  readonly refundId: string
  /**
   * The payment the row refunds, where a line's refund goes to more than one: the bill's card and
   * the booking's prepayment (D181). Left out, the bill's.
   */
  readonly paymentId?: string
  /** The card of a group payment it went to; null on a payment with one card. */
  readonly holdId: string | null
  readonly amountMinor: number
  /** Who wrote the row last, not who asked for the refund: that is read from the Log (#1211). */
  readonly actor: string
}

/** Where one line's refund stands, over every card. */
export interface LineRefundStanding {
  /**
   * `sending` while any card's refund is on its way; then `unknown` while nobody knows how one
   * ended; `refunded` once every card's went back; `failed` once every card's has ended and one or
   * more did not go through.
   */
  readonly state: StaffLineRefundState
  /**
   * `sending` and `refunded`: what goes back, over every card. `unknown`: the part nobody knows of.
   * `failed`: what did not go through, the part staff can send again.
   */
  readonly amountMinor: number
  /**
   * What went back, over every card: what the provider confirmed, and what a person recorded as
   * refunded. Above zero on a line partly refunded.
   */
  readonly refundedMinor: number
  /** The first row that stands: its id names who asked for it, from the Log (`refundAskers`). */
  readonly first: LineRefundRow
}

/** The key of one card of a line: its payment (the bill's or the prepayment's) and its hold. */
export function lineRefundCardKey(row: Pick<LineRefundRow, 'paymentId' | 'holdId'>): string {
  return `${row.paymentId ?? ''}:${row.holdId ?? ''}`
}

/**
 * The row that stands on each card of a line, from its rows oldest first: a row that did not fail
 * stands over any failed one; else the newest stands (a card whose tries ran out).
 */
export function standingRefundRows<Row extends LineRefundRow>(rows: readonly Row[]): Row[] {
  const byCard = new Map<string, Row>()
  for (const row of rows) {
    const key = lineRefundCardKey(row)
    const standing = byCard.get(key)
    if (standing === undefined || row.failedAt === null || standing.failedAt !== null) {
      byCard.set(key, row)
    }
  }
  return [...byCard.values()]
}

const sumOf = (rows: readonly LineRefundRow[]) =>
  rows.reduce((total, row) => addMinor(total, row.amountMinor), 0)

/**
 * The state of one line's refund from its rows, oldest first; null for a line with none.
 * - `sending` while any card's refund is not yet confirmed by the provider (a card that did not go
 *   through is retried meanwhile; #546);
 * - `unknown` while nobody knows how a card's ended, and none is on its way (#1290);
 * - `refunded` once every card's went back;
 * - `failed` once every card's has ended and one or more did not go through: every card's, or one
 *   card's whose tries ran out while the others were confirmed (#987 item 2).
 */
export function lineRefundStanding(rows: readonly LineRefundRow[]): LineRefundStanding | null {
  const standing = standingRefundRows(rows)
  const [first] = standing
  if (first === undefined) return null
  const live = standing.filter((row) => row.failedAt === null)
  const failed = standing.filter((row) => row.failedAt !== null)
  const refundedMinor = sumOf(
    live.filter((row) => row.confirmedAt !== null || standingAnswer(row) === 'refunded'),
  )
  if (live.some(refundUnderWay)) {
    return { state: 'sending', amountMinor: sumOf(live), refundedMinor, first }
  }
  const unknown = live.filter(refundNotKnown)
  if (unknown.length > 0) {
    return { state: 'unknown', amountMinor: sumOf(unknown), refundedMinor, first }
  }
  if (failed.length === 0) {
    return { state: 'refunded', amountMinor: sumOf(live), refundedMinor, first }
  }
  return { state: 'failed', amountMinor: sumOf(failed), refundedMinor, first }
}
