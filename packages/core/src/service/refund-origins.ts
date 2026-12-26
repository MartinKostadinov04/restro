// Whose a refund is, by its origin (`payment_refunds.origin`). A leaf, so that the rule of what
// still holds card money at a venue (`open-payments.ts`) reads it as the refund's commands do.

/**
 * The origins of the refunds Restro sends itself (D148): a line not served, and a card's whole
 * capture given back when its group payment ended before the close (`share_ended`, D202, #1068).
 * Every other row is one the venue made in its own dashboard, read back.
 */
export const OWN_REFUND_ORIGINS: readonly string[] = ['line', 'share_ended']

/** True for a refund Restro sends itself (`OWN_REFUND_ORIGINS`). */
export function ownRefund(row: { readonly origin: string }): boolean {
  return OWN_REFUND_ORIGINS.includes(row.origin)
}
