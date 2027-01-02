// Where the whole-card refunds of a group payment that ended before its close stand (D202, #1068;
// `share_ended` rows, the refund job's). Pure: no I/O, so the route's command (`payment.undone`) and
// the worker's step read the same rule.
//
// The lines go back once every captured card's refund has ended: sent to the provider, or failed
// on its last try (`REFUND_CARD_TRIES`). A card whose tries ran out is the venue's to refund itself:
// Tonight lists it for a manager ("Needs you", `refundsFailed`), and keeping the lines
// on the payment table would only hold the open bill away from its table.

import { refundNotKnown } from './refund-result'

/**
 * How many times one card's refund of a group payment's line is asked of the provider, the first
 * included, before it stays "did not go through" (#546). A refusal is the provider's final word for
 * that idempotency key, so each try is a row of its own with its own id and key; the failed row paid
 * nothing, so a new one can never pay that card twice. A card's whole refund (`share_ended`) is
 * tried as many times.
 */
export const REFUND_CARD_TRIES = 3

/** One card of the share, as the rule reads it. */
export interface ShareRefundCard {
  readonly id: string
  readonly state: string
  readonly capturedMinor: number | null
  /** What the provider's reading says went back to the card, the venue's own refunds included. */
  readonly refundedMinor: number
}

/** One `share_ended` refund row, as the rule reads it. */
export interface ShareRefundTry {
  readonly holdId: string | null
  readonly failedAt: Date | null
  readonly providerRefundRef: string | null
  /** When the provider said that it holds the refund (#1398): sent, and not made yet. */
  readonly pendingAt: Date | null
  readonly confirmedAt: Date | null
  /** When Restro said that nobody knows whether it went through (#1290); null for any other. */
  readonly unknownAt: Date | null
  /** What a person recorded since (`REFUND_ANSWERS`). */
  readonly answer: string | null
}

/**
 * True once every captured card's whole refund has ended: one try sent (the provider gave it an id,
 * and it did not fail), or every try failed and they ran out, or nothing is left to give back (the
 * venue refunded the card itself, #1290). One whose result isn't known has ended as well, whatever a
 * person answers: Restro sends that card nothing more. True where no card was captured.
 */
export function shareRefundsEnded(
  cards: readonly ShareRefundCard[],
  tries: readonly ShareRefundTry[],
): boolean {
  return cards
    .filter((card) => card.state === 'captured' && (card.capturedMinor ?? 0) > 0)
    .every((card) => {
      const mine = tries.filter((row) => row.holdId === card.id)
      if (mine.some((row) => row.failedAt === null && row.providerRefundRef !== null)) return true
      if (mine.some((row) => row.unknownAt !== null)) return true
      const nothingLeft = card.refundedMinor >= (card.capturedMinor ?? 0)
      return (
        mine.length >= (nothingLeft ? 1 : REFUND_CARD_TRIES) &&
        mine.every((row) => row.failedAt !== null)
      )
    })
}

/**
 * True while the card is charged and Restro gives nothing of it back any more: its tries ran out, or
 * a person recorded that the last one did not go through, and the venue has not refunded it in full
 * itself. The guest who paid with it is told so (#1290).
 */
export function cardRefundFailed(card: ShareRefundCard, tries: readonly ShareRefundTry[]): boolean {
  const captured = card.capturedMinor ?? 0
  if (card.state !== 'captured' || captured <= 0 || card.refundedMinor >= captured) return false
  const mine = tries.filter((row) => row.holdId === card.id)
  return (
    mine.every((row) => row.failedAt !== null) &&
    (mine.length >= REFUND_CARD_TRIES || mine.some((row) => row.unknownAt !== null))
  )
}

/**
 * True while the card is charged and nobody knows whether it was given back (#1290): the guest who
 * paid with it is told so, and to ask the staff. A refund the provider had keeps its amount in
 * `refundedMinor` (#1412), so the card's total alone never says that the money went back.
 */
export function cardRefundNotKnown(
  card: ShareRefundCard,
  tries: readonly ShareRefundTry[],
): boolean {
  const captured = card.capturedMinor ?? 0
  if (card.state !== 'captured' || captured <= 0) return false
  const unknown = tries.filter((row) => row.holdId === card.id && refundNotKnown(row))
  return unknown.some((row) => row.pendingAt !== null || card.refundedMinor < captured)
}
