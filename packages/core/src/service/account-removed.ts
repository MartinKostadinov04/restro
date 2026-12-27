// What a payment's ending needs to know about an account the venue removed Restro from (D213,
// #1290), shared by a table's payment (`payment-account-gone.ts`), a song request's
// (`songs/money.ts`) and a booking's prepayment (`reservations/prepayment.ts`, D214).

import { alerts, paymentAccounts } from '@restro/db'
import { eq, sql } from 'drizzle-orm'

import { newId } from '../ids'
import { accessRemovedAt } from '../payment-connection'
import { PAYMENT_OUTCOME_UNKNOWN_KIND } from './alert-rules'
import type { ServiceTx } from './definition'

/** Why a payment ended here, kept on it and on each of its cards. */
export const ACCESS_REMOVED_REASON = 'access_removed'

/**
 * True where the venue removed Restro at the account named, now or since (D213).
 *
 * The caller holds the payment's lock, and a stop of paying locks the account and then the payments
 * kept at it (`stopLivePayments`, #1290). So the account is locked only where it reads as removed:
 * a stop of paying locks no payment at a removed account, and the two can't wait for each other.
 */
export async function accountRemoved(
  stx: ServiceTx,
  account: { readonly providerKind: string; readonly accountRef: string },
): Promise<boolean> {
  const read = () =>
    stx.tx
      .select({
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        checks: paymentAccounts.checks,
      })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, stx.venueId))
  const [seen] = await read()
  if (!accessRemovedAt(seen ?? null, account)) return false
  // Shared, so a venue that connects the same account again waits for this ending, or is seen by it.
  const [row] = await read().for('share')
  return accessRemovedAt(row ?? null, account)
}

/**
 * Tells Restro's team that nobody knows if a payment was charged (D213): once per payment, with no
 * amount, no song and no guest. The caller locked the alert's place in the lock order.
 */
export async function raiseOutcomeUnknown(
  stx: ServiceTx,
  payment: {
    readonly id: string
    readonly tableId: string | null
    readonly sittingId: string | null
    readonly songRequestId?: string | null
    readonly reservationId?: string | null
  },
): Promise<void> {
  const id = newId('al')
  const song = payment.songRequestId ?? null
  const booking = payment.reservationId ?? null
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_OUTCOME_UNKNOWN_KIND,
    audience: 'restro',
    subjectId: payment.id,
    permission: null,
    details: {
      paymentId: payment.id,
      ...(song === null ? { tableId: payment.tableId } : { songRequestId: song }),
      ...(booking === null ? {} : { reservationId: booking }),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    paymentId: payment.id,
    ...(song === null ? {} : { songRequestId: song }),
    ...(booking === null ? {} : { reservationId: booking }),
    ...(payment.tableId === null ? {} : { tableId: payment.tableId }),
    ...(payment.sittingId === null ? {} : { sittingId: payment.sittingId }),
    reason: PAYMENT_OUTCOME_UNKNOWN_KIND,
    details: { alertId: id },
  })
}
