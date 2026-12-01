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

import { addMinor } from '../money'
import type { LineRefundState } from './bill'

/** One `line` refund row of a line, as the reads need it. */
export interface LineRefundRow {
  readonly refundId: string
  /**
   * The payment the row refunds, where a line's refund goes to more than one: the bill's card and
   * the booking's prepayment (D181). Left out, the bill's.
   */
  readonly paymentId?: string
  /** The card of a group payment it went to; null on a payment with one card. */
  readonly holdId: string | null
  readonly amountMinor: number
  readonly failedAt: Date | null
  readonly confirmedAt: Date | null
  readonly actor: string
}

/** Where one line's refund stands, over every card. */
export interface LineRefundStanding {
  /** `sending` until every card is confirmed, then `refunded`. */
  readonly state: LineRefundState
  /** What goes back, over every card. */
  readonly amountMinor: number
  /** The first row that stands: its id and who asked for it. */
  readonly first: LineRefundRow
}

/**
 * The state of one line's refund from its rows, oldest first; null for a line with none.
 * - `sending` while any card's refund is not yet confirmed by the provider, and while some cards
 *   are confirmed and another's did not go through (that card is retried; #546);
 * - `refunded` once the provider confirmed every card's;
 * - `failed` when every card's did not go through.
 */
export function lineRefundStanding(rows: readonly LineRefundRow[]): LineRefundStanding | null {
  const byCard = new Map<string, LineRefundRow>()
  for (const row of rows) {
    const key = `${row.paymentId ?? ''}:${row.holdId ?? ''}`
    const standing = byCard.get(key)
    // A row that did not fail stands over any failed one; else the newest stands.
    if (standing === undefined || row.failedAt === null || standing.failedAt !== null) {
      byCard.set(key, row)
    }
  }
  const standing = [...byCard.values()]
  const [first] = standing
  if (first === undefined) return null
  const live = standing.filter((row) => row.failedAt === null)
  const amountMinor = (live.length === 0 ? standing : live).reduce(
    (total, row) => addMinor(total, row.amountMinor),
    0,
  )
  const state: LineRefundState =
    live.length === 0
      ? 'failed'
      : live.length === standing.length && live.every((row) => row.confirmedAt !== null)
        ? 'refunded'
        : 'sending'
  return { state, amountMinor, first }
}
