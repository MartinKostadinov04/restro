// A refund the provider holds (#1398): asked for, by Restro or outside it, and not made. Its notice
// says when it is made or fails; besides that the worker reads it again, at most once an hour.
//
// The reading has an end, whatever becomes of the notice:
//   - made or failed: `payment.observe` empties `pending_at`, and the row is not read again;
//   - the venue removed Restro at the account the card was charged at, or that account is closed
//     (`accessRemovedAt`): it never comes back (D213), so nothing can be read there any more;
//   - the provider's complete list of the card's refunds no longer holds it: one step keeps that
//     (`REFUND_NOT_LISTED_STEP`);
//   - the venue is deleted.
// None of the last three writes that the refund was made or that it failed: only the provider says so.
// Should a later notice's reading show it after all, `payment.observe` records it as ever.
//
// A day after it was found held the people who hold `payments.todo_see` are told once
// (`PAYMENT_REFUND_HELD_KIND`): the usual cause, too little money in the account, is theirs to mend.

import {
  alerts,
  authOrganization,
  type DbPool,
  paymentAccounts,
  paymentHolds,
  paymentRefunds,
  paymentSteps,
  payments,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { accessRemovedAt } from '../payment-connection'
import { refundAccountRemoved } from './access-wait'
import { closeAlertRows, openAlertsOf } from './alert-rows'
import { alertPermission, PAYMENT_REFUND_HELD_KIND } from './alert-rules'
import { defineCommand } from './definition'
import { refusedLock } from './pay-route'
import { lockRefundRoute } from './payment-refunds'
import { REFUND_NOT_LISTED_STEP, refundHeldUntoldSql, refundNotListedSql } from './refund-steps'
import { accepted, refused } from './results'

/** One refund the provider holds. */
export interface HeldRefund {
  readonly refundId: string
  /** *Backend*: the provider's id of it. */
  readonly providerRefundRef: string | null
  /** When a reading first found it held. */
  readonly pendingAt: Date
  /** Held for a day, and nobody was told of that yet. */
  readonly untoldForADay: boolean
}

/** One provider payment with refunds the provider holds: one reading answers for all of them. */
export interface HeldRefundRead {
  readonly tenantId: string
  readonly venueId: string
  readonly paymentId: string
  /** The card of a group payment; null on a payment of one card. */
  readonly holdId: string | null
  readonly providerKind: string
  /** *Backend*: the provider's ids; only the worker reads them. */
  readonly accountRef: string
  readonly providerPaymentRef: string
  /** Longest held first. */
  readonly refunds: readonly [HeldRefund, ...HeldRefund[]]
}

/** The provider payments whose held refunds can still be read again, of every venue. */
export async function heldRefundReads(pool: DbPool): Promise<readonly HeldRefundRead[]> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const reads = new Map<string, HeldRefundRead>()
  for (const { id: tenantId } of organisations) {
    const rows = await withTenant(pool, tenantId, (tx) =>
      tx
        .select({
          venueId: paymentRefunds.venueId,
          paymentId: paymentRefunds.paymentId,
          holdId: paymentRefunds.holdId,
          refundId: paymentRefunds.id,
          providerRefundRef: paymentRefunds.providerRefundRef,
          pendingAt: paymentRefunds.pendingAt,
          untoldForADay: refundHeldUntoldSql,
          providerKind: payments.providerKind,
          // Where the card was charged, which may not be the venue's account by now (D213 §1).
          chargedAt: sql<
            string | null
          >`coalesce(${paymentHolds.providerAccountRef}, ${payments.providerAccountRef})`,
          providerPaymentRef: sql<
            string | null
          >`case when ${paymentRefunds.holdId} is null then ${payments.providerPaymentRef} else ${paymentHolds.providerPaymentRef} end`,
          accountKind: paymentAccounts.providerKind,
          accountRef: paymentAccounts.accountRef,
          checks: paymentAccounts.checks,
        })
        .from(paymentRefunds)
        .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
        .innerJoin(venues, eq(venues.id, paymentRefunds.venueId))
        .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
        .leftJoin(paymentAccounts, eq(paymentAccounts.venueId, paymentRefunds.venueId))
        .where(
          and(
            isNotNull(paymentRefunds.pendingAt),
            isNull(paymentRefunds.failedAt),
            isNull(venues.archivedAt),
            sql`not ${refundNotListedSql}`,
          ),
        )
        .orderBy(asc(paymentRefunds.pendingAt), asc(paymentRefunds.id)),
    )
    for (const row of rows) {
      const { paymentId, holdId, providerKind, providerPaymentRef, pendingAt } = row
      const account =
        row.accountKind === null
          ? null
          : { providerKind: row.accountKind, accountRef: row.accountRef, checks: row.checks }
      // A payment from before its own account was recorded was charged at the venue's.
      const accountRef =
        row.chargedAt ?? (account?.providerKind === providerKind ? account.accountRef : null)
      if (accountRef === null || providerPaymentRef === null || pendingAt === null) continue
      if (accessRemovedAt(account, { providerKind, accountRef })) continue
      const refund: HeldRefund = {
        refundId: row.refundId,
        providerRefundRef: row.providerRefundRef,
        pendingAt,
        untoldForADay: row.untoldForADay,
      }
      const key = `${paymentId}|${holdId ?? ''}`
      const earlier = reads.get(key)
      reads.set(key, {
        tenantId,
        venueId: row.venueId,
        paymentId,
        holdId,
        providerKind,
        accountRef,
        providerPaymentRef,
        refunds: earlier === undefined ? [refund] : [...earlier.refunds, refund],
      })
    }
  }
  return [...reads.values()]
}

/**
 * `payment.refund_held` (the worker), after a reading of a held refund: `listed: false` keeps that the
 * provider's complete list no longer holds it, so it is not read again; otherwise, once it is held for
 * a day, the venue is told, once per refund for good. No amount and no state of the refund changes.
 */
export function paymentRefundHeld() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_held'),
      refundId: idSchema('rf'),
      listed: z.boolean(),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const own = and(
        eq(paymentRefunds.id, command.refundId),
        eq(paymentRefunds.venueId, stx.venueId),
      )
      const [found] = await stx.tx
        .select({ paymentId: paymentRefunds.paymentId })
        .from(paymentRefunds)
        .where(own)
      if (found === undefined) return refused(null, 'refund_missing')
      const locked = await lockRefundRoute(stx, found.paymentId, [PAYMENT_REFUND_HELD_KIND])
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const [row] = await stx.tx
        .select({
          holdId: paymentRefunds.holdId,
          held: sql<boolean>`${paymentRefunds.pendingAt} is not null and ${paymentRefunds.failedAt} is null`,
          notListed: refundNotListedSql,
          untoldForADay: refundHeldUntoldSql,
        })
        .from(paymentRefunds)
        .where(own)
      const unchanged = accepted(null, { details: { changed: false } })
      if (row?.held !== true || row.notListed) return unchanged
      if (!command.listed) {
        await stx.tx.insert(paymentSteps).values({
          tenantId: stx.tenantId,
          venueId: stx.venueId,
          paymentId: payment.id,
          holdId: null,
          step: REFUND_NOT_LISTED_STEP,
          outcome: 'done',
          answer: null,
          idempotencyKey: command.refundId,
          lines: null,
          ...stx.provenance,
        })
        // What it says, that the provider holds the refund, is not known any more.
        await closeAlertRows(
          stx,
          await openAlertsOf(stx, payment.id, PAYMENT_REFUND_HELD_KIND, command.refundId),
        )
        return accepted(null, { details: { changed: true } })
      }
      if (!row.untoldForADay || (await refundAccountRemoved(stx, payment, row.holdId))) {
        return unchanged
      }
      await stx.tx.insert(alerts).values({
        id: newId('al'),
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        serviceDate: stx.serviceDate,
        kind: PAYMENT_REFUND_HELD_KIND,
        audience: 'venue',
        subjectId: payment.id,
        permission: alertPermission(PAYMENT_REFUND_HELD_KIND, 'venue'),
        details: {
          paymentId: payment.id,
          refundId: command.refundId,
          tableId: payment.tableId,
          ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
          ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
          providerKind: payment.providerKind,
        },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      return accepted(null, { details: { changed: true } })
    },
  })
}

/** This file's command, for the registry. */
export const HELD_REFUND_COMMANDS = { 'payment.refund_held': paymentRefundHeld() } as const
