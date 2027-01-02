// What the words of a stopped payment need to know of its charged cards, read as it is now (#1516,
// #1529). Apart from the rule itself (`check-failed.ts`), which the alert's message imports.
import { paymentAccounts, paymentHolds, payments, type ReadTx } from '@restro/db'
import { and, eq, gt, inArray, sql } from 'drizzle-orm'

import { accessRemovedAt } from '../payment-connection'
import type { ChargedCard } from './check-failed'
import { payingOffer } from './pay-first'

/**
 * Which of these payments had a card charged, and what the words need to know of each. One statement
 * where none had; otherwise the venue's account is read once too, however many there are. Only a shared
 * payment keeps its cards apart (`payment_holds`): one card's payment stops before its close only
 * while Restro knows its card is not charged. A charge the provider tells of after that payment ended
 * is recorded only in the Log (`payment.late_answer`), which `chargedAfterNotCharged` reads.
 */
export async function paymentsWithChargedCard(
  tx: ReadTx,
  venueId: string,
  paymentIds: readonly string[],
): Promise<ReadonlyMap<string, ChargedCard>> {
  if (paymentIds.length === 0) return new Map()
  const rows = await tx
    .selectDistinct({
      paymentId: paymentHolds.paymentId,
      providerKind: payments.providerKind,
      startedAt: payments.createdAt,
      accountRef: sql<
        string | null
      >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef})`,
    })
    .from(paymentHolds)
    .innerJoin(payments, eq(payments.id, paymentHolds.paymentId))
    .where(
      and(
        eq(paymentHolds.venueId, venueId),
        inArray(paymentHolds.paymentId, [...paymentIds]),
        gt(paymentHolds.capturedMinor, 0),
      ),
    )
  if (rows.length === 0) return new Map()
  const [account = null] = await tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      checks: paymentAccounts.checks,
      connectedAt: paymentAccounts.connectedAt,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  const payingWorks = (await payingOffer(tx, { venueId, paused: false })).state === 'on'
  const connectedAt = account?.connectedAt ?? null
  const charged = new Map<string, ChargedCard>()
  for (const { paymentId, providerKind, startedAt, accountRef } of rows) {
    // A payment from before its own account was recorded was charged at the venue's (D213 §1).
    const at = accountRef ?? (account?.providerKind === providerKind ? account.accountRef : null)
    const removed = at !== null && accessRemovedAt(account, { providerKind, accountRef: at })
    charged.set(paymentId, {
      accountRemoved: removed || charged.get(paymentId)?.accountRemoved === true,
      // Paying that is still on at the account the payment started at says nothing: a refused access
      // pauses it only after the refusal.
      guestsCanPayAgain: payingWorks && connectedAt !== null && connectedAt > startedAt,
    })
  }
  return charged
}
