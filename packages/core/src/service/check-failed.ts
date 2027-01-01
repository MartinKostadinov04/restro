// Why a payment stopped before its close, as staff read it (#1516): the one rule behind the
// `payment_check_failed` alert, for Tonight (`read.ts`) and for the alert's message
// (`alert-text.ts`).
import { paymentHolds, type ReadTx } from '@restro/db'
import { and, eq, gt, inArray } from 'drizzle-orm'

import { ACCESS_REMOVED_REASON } from './account-removed'
import { ACCESS_REFUSED_REASON } from './capture-stop-rule'

/**
 * - `charged`: a card of the payment was charged, and Restro gives it back in full.
 * - `access_refused`: no card was charged, the provider refused Restro's access.
 * - `access_removed`: no card was charged, the venue removed Restro at its account.
 * - `not_charged`: no card was charged, for any other reason.
 */
export type CheckFailedCase = 'charged' | 'access_refused' | 'access_removed' | 'not_charged'

/**
 * The case of one alert. A charged card wins over the reason the alert keeps, and it is the charge
 * that counts, never the state of its refund.
 */
export function checkFailedCase(
  details: Readonly<Record<string, unknown>>,
  cardCharged: boolean,
): CheckFailedCase {
  if (cardCharged) return 'charged'
  if (details.reason === ACCESS_REFUSED_REASON) return 'access_refused'
  if (details.reason === ACCESS_REMOVED_REASON) return 'access_removed'
  return 'not_charged'
}

/**
 * Which of these payments had a card charged, in one statement however many there are. Only a shared
 * payment keeps its cards apart (`payment_holds`): one card's payment stops before its close only
 * while Restro knows its card is not charged. A charge the provider tells of after that payment ended
 * is recorded only in the Log (`payment.late_answer`), and is not read here.
 */
export async function paymentsWithChargedCard(
  tx: Pick<ReadTx, 'selectDistinct'>,
  venueId: string,
  paymentIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (paymentIds.length === 0) return new Set()
  const rows = await tx
    .selectDistinct({ paymentId: paymentHolds.paymentId })
    .from(paymentHolds)
    .where(
      and(
        eq(paymentHolds.venueId, venueId),
        inArray(paymentHolds.paymentId, [...paymentIds]),
        gt(paymentHolds.capturedMinor, 0),
      ),
    )
  return new Set(rows.map((row) => row.paymentId))
}
