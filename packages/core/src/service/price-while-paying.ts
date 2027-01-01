// A price that changes while a guest pays for an order that is not in yet (D222, #1479): whether
// Restro has read another price than the one they agreed to, and what their own phone is told once
// the payment ended for it. Reads only: `payment.prices_changed` ends the payment.

import {
  type DbPool,
  paymentSteps,
  payments,
  type ReadTx,
  sentOrders,
  withTenant,
} from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { orderLineKey } from '../table-order'
import { PRICE_CHANGED_REASON } from './end-reasons'
import { heldOnce } from './guest-stopped'
import { changedPrices, newPricesOf } from './price-check'
import type { PriceChange } from './results'
import { loadSendMenu, type SendMenu } from './send-menu'
import { sentOrderLinesOf } from './sent-order-line'

interface Venue {
  readonly tenantId: string
  readonly venueId: string
}

/**
 * The prices an order was sent at, against the newest Restro has read for its table. A line whose
 * price is the POS's own last answer is left out: its guest was asked about it and confirmed it, and
 * the menu is not what that POS charges now (a happy hour), so a menu read says nothing about it. A
 * confirmed price is not asked about twice (D222); the POS itself is asked again before the order
 * goes in, and its answer decides.
 */
function changesSince(menu: SendMenu | null, stored: unknown): PriceChange[] {
  // No menu is published for the table (any more): nothing says what the items cost now.
  if (menu === null) return []
  return changedPrices(
    menu,
    sentOrderLinesOf(stored)
      .filter(
        (line) => menu.lastFromPos?.get(orderLineKey({ ...line, note: '' })) !== line.unitMinor,
      )
      .map((line) => ({ ...line, seenUnitMinor: line.unitMinor })),
  )
}

/**
 * The items of a pay-first payment's order that no longer cost what its guest agreed to, by Restro's
 * newest reading of the menu; empty where none changed or nothing can be compared.
 */
export async function pricesReadSinceSend(
  pool: DbPool,
  target: Venue & { readonly paymentId: string },
): Promise<PriceChange[]> {
  const [order] = await withTenant(pool, target.tenantId, (tx) =>
    tx
      .select({ tableId: sentOrders.tableId, lines: sentOrders.lines })
      .from(payments)
      .innerJoin(sentOrders, eq(sentOrders.id, payments.sentOrderId))
      .where(
        and(
          eq(payments.id, target.paymentId),
          eq(payments.venueId, target.venueId),
          eq(payments.kind, 'pay_first'),
        ),
      ),
  )
  if (order === undefined) return []
  return changesSince(await loadSendMenu(pool, { ...target, tableId: order.tableId }), order.lines)
}

/**
 * The venue's payments with a card form open on a phone whose order has a newly read price: the ones
 * to end before the card is confirmed.
 */
export async function openPaymentsAtOldPrices(pool: DbPool, venue: Venue): Promise<string[]> {
  const open = await withTenant(pool, venue.tenantId, (tx) =>
    tx
      .select({ id: payments.id, tableId: sentOrders.tableId, lines: sentOrders.lines })
      .from(payments)
      .innerJoin(sentOrders, eq(sentOrders.id, payments.sentOrderId))
      .where(
        and(
          eq(payments.venueId, venue.venueId),
          eq(payments.kind, 'pay_first'),
          eq(payments.state, 'awaiting_guest'),
        ),
      ),
  )
  const menus = new Map<string, SendMenu | null>()
  const old: string[] = []
  for (const payment of open) {
    if (!menus.has(payment.tableId)) {
      menus.set(payment.tableId, await loadSendMenu(pool, { ...venue, tableId: payment.tableId }))
    }
    if (changesSince(menus.get(payment.tableId) ?? null, payment.lines).length > 0) {
      old.push(payment.id)
    }
  }
  return old
}

/** What the phone that paid is asked once its payment ended for a new price, and its card's part. */
export interface PriceChangedWhilePaying {
  readonly changes: readonly PriceChange[]
  /** No card form was open yet; one was; or the card held the amount, which was let go. */
  readonly card: 'unopened' | 'opened' | 'held'
}

/** The answer a `release` step carries where the worker found the amount held as it let it go. */
export const RELEASED_HOLD_ANSWER = 'held'

/**
 * The question for the phone of a payment that ended for a new price, or null for any other payment.
 * Only once it is `released`: while it is being cancelled the card may still hold the amount (D72).
 */
export async function newPricesOfPayment(
  reads: { readonly tx: Pick<ReadTx, 'select'>; readonly venueId: string },
  payment: {
    readonly id: string
    readonly kind: string
    readonly state: string
    readonly reason: string | null
    readonly sentOrderId: string | null
    readonly confirmBy: Date | null
  },
): Promise<PriceChangedWhilePaying | null> {
  if (
    payment.kind !== 'pay_first' ||
    payment.state !== 'released' ||
    payment.reason !== PRICE_CHANGED_REASON ||
    payment.sentOrderId === null
  ) {
    return null
  }
  const [order] = await reads.tx
    .select({ lines: sentOrders.lines })
    .from(sentOrders)
    .where(and(eq(sentOrders.id, payment.sentOrderId), eq(sentOrders.venueId, reads.venueId)))
  const changes = newPricesOf(sentOrderLinesOf(order?.lines))
  if (changes.length === 0) return null
  const [letGo] = await reads.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(
      and(
        eq(paymentSteps.paymentId, payment.id),
        eq(paymentSteps.step, 'release'),
        eq(paymentSteps.answer, RELEASED_HOLD_ANSWER),
      ),
    )
    .limit(1)
  const held = letGo !== undefined || (await heldOnce(reads, payment.id)).has(null)
  return { changes, card: held ? 'held' : payment.confirmBy === null ? 'unopened' : 'opened' }
}
