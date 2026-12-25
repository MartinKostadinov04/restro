// Where the whole-card refunds of a group payment that ended before its close stand (D202, #1068;
// `share_ended` rows, the refund job's). Pure: no I/O, so the route's command (`payment.undone`) and
// the worker's step read the same rule.
//
// The lines go back once every captured card's refund has ended: sent to the provider, or failed
// on its last try (`REFUND_CARD_TRIES`). A card whose tries ran out is the venue's to refund itself:
// Tonight lists it for a manager ("Needs you", `refundsFailedAfterStorno`), and keeping the lines
// on the payment table would only hold the open bill away from its table.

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
}

/**
 * True once every captured card's whole refund has ended: one try sent (the provider gave it an id,
 * and it did not fail), or every try failed and they ran out, or nothing is left to give back (the
 * venue refunded the card itself, #1290). True where no card was captured.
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
      const nothingLeft = card.refundedMinor >= (card.capturedMinor ?? 0)
      return (
        mine.length >= (nothingLeft ? 1 : REFUND_CARD_TRIES) &&
        mine.every((row) => row.failedAt !== null)
      )
    })
}

/**
 * True while the card is charged and Restro gives nothing of it back any more: its tries ran out,
 * and the venue has not refunded it in full itself. The guest who paid with it is told so (#1290).
 */
export function cardRefundFailed(card: ShareRefundCard, tries: readonly ShareRefundTry[]): boolean {
  const captured = card.capturedMinor ?? 0
  if (card.state !== 'captured' || captured <= 0 || card.refundedMinor >= captured) return false
  const mine = tries.filter((row) => row.holdId === card.id)
  return mine.length >= REFUND_CARD_TRIES && mine.every((row) => row.failedAt !== null)
}
