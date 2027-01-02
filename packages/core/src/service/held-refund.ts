// A refund the provider holds (#1398): asked for, by Restro or outside it, and not made. Its notice
// says when it is made or fails; besides that the worker reads it again, at most once an hour.
//
// The reading has an end, whatever becomes of the notice:
//   - made or failed: `payment.observe` records it, and the row is not read again;
//   - the venue removed Restro at the account the card was charged at, or that account is closed
//     (`accessRemovedAt`): it never comes back (D213), so nothing can be read there any more;
//   - the provider's complete list of the card's refunds doesn't hold it;
//   - the venue is deleted.
// The second and the third end it as not known (`recordNotKnown`, #1412): nothing says that it was made
// or that it failed, and a person finds out at the provider (`payment.refund_answer`). Should a later
// reading show it after all, `payment.observe` records it as ever, and one held again is read again.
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
  payments,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { accessRemovedAt } from '../payment-connection'
import { refundAccountRemoved } from './access-wait'
import { alertPermission, PAYMENT_REFUND_HELD_KIND } from './alert-rules'
import { defineCommand } from './definition'
import { refusedLock } from './pay-route'
import { lockRefundRoute, NOT_KNOWN_ALERT_KINDS, recordNotKnown } from './payment-refunds'
import { refundHeld, refundHeldSql } from './refund-result'
import { refundHeldUntoldSql } from './refund-steps'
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
  /** Restro was removed from the account: nothing is read there, and its refunds end as not known. */
  readonly removed: boolean
  /** Longest held first. */
  readonly refunds: readonly [HeldRefund, ...HeldRefund[]]
}

/** The provider payments with refunds the provider holds, of every venue that still stands. */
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
        .where(and(refundHeldSql, isNull(venues.archivedAt)))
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
        removed: accessRemovedAt(account, { providerKind, accountRef }),
        refunds: earlier === undefined ? [refund] : [...earlier.refunds, refund],
      })
    }
  }
  return [...reads.values()]
}

/**
 * `payment.refund_held` (the worker), of a refund the provider holds: `listed` is whether the
 * provider's complete list holds it, null where Restro was removed from the account and nothing can be
 * read. One it doesn't hold, or that can't be read any more, ends as not known. A listed one is told
 * to the venue once it is held for a day, once per refund for good.
 */
export function paymentRefundHeld() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_held'),
      refundId: idSchema('rf'),
      listed: z.boolean().nullable(),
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
      const locked = await lockRefundRoute(stx, found.paymentId, NOT_KNOWN_ALERT_KINDS)
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const [row] = await stx.tx
        .select({ refund: paymentRefunds, untoldForADay: refundHeldUntoldSql })
        .from(paymentRefunds)
        .where(own)
        .for('update')
      const unchanged = accepted(null, { details: { changed: false } })
      if (row === undefined || !refundHeld(row.refund)) return unchanged
      const removed = await refundAccountRemoved(stx, payment, row.refund.holdId)
      if (command.listed === false || (command.listed === null && removed)) {
        await recordNotKnown(stx, payment, row.refund, removed ? 'access_lost' : 'not_listed')
        return accepted(null, { details: { changed: true } })
      }
      if (command.listed === null || !row.untoldForADay || removed) return unchanged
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
