// The refunds a payment provider holds (#1398): asked for, by Restro or outside it, and not made.
// Their notice says when they are made or fail. Besides it the refund job (`payment-refunds.ts`)
// reads each card that has one again, at most once an hour, for as long as `heldRefundReads` names
// it; that file says what ends the reading. One at an account Restro was removed from ends at once,
// with no call.
//
// It runs after the refunds that wait to be sent, in what is left of the run's time, and reads at
// least one card whose hour has come: neither holds the other back. Nothing here logs an amount or a
// provider id.

import { type PaymentProvider, providerRef } from '@restro/core'
import {
  applyService,
  type HeldRefund,
  type HeldRefundRead,
  heldRefundReads,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { describeError } from '../errors'
import type { Logger } from '../logger'

/** How long after a reading, good or not, a card's held refunds are read again. */
export const HELD_REFUND_READ_EVERY_MS = 60 * 60_000

/**
 * When each card's held refunds are read next, by payment and card. Kept in the worker's memory only:
 * after a start the hours are counted from when the refund was found held, so a worker that starts
 * again and again doesn't read at each start.
 */
export type HeldRefundTimes = Map<string, number>

interface Env {
  readonly pool: DbPool
  readonly log: Logger
  readonly jobId: string
}

const keyOf = (row: HeldRefundRead) => `${row.paymentId}|${row.holdId ?? ''}`

/** The first whole hour after the refund was found held that has not passed yet. */
function firstTime(row: HeldRefundRead, now: number): number {
  const since = row.refunds[0].pendingAt.getTime()
  const hours = Math.max(1, Math.ceil((now - since) / HELD_REFUND_READ_EVERY_MS))
  return since + hours * HELD_REFUND_READ_EVERY_MS
}

const asWorker = (env: Env, row: HeldRefundRead) => ({
  tenantId: row.tenantId,
  venueId: row.venueId,
  origin: 'worker' as const,
  actor: { kind: 'system' as const },
  jobId: env.jobId,
  via: 'worker' as const,
})

/** Ends the refunds of a card that can't be read any more: nobody knows how they ended. */
async function endUnread(env: Env, row: HeldRefundRead): Promise<void> {
  for (const { refundId } of row.refunds) {
    await applyService(
      env.pool,
      { type: 'payment.refund_held', refundId, listed: null },
      asWorker(env, row),
    )
  }
}

/** Reads one card's payment and refunds and records them; then what is left to say of the held ones. */
async function readOne(
  env: Env,
  provider: Pick<PaymentProvider, 'readPayment' | 'readRefunds'>,
  row: HeldRefundRead,
): Promise<'read' | 'unread'> {
  const about = { paymentId: row.paymentId, holdId: row.holdId }
  const account = providerRef(row.accountRef)
  const paymentRef = providerRef(row.providerPaymentRef)
  const payment = await provider.readPayment(account, paymentRef)
  const refunds = payment.complete ? await provider.readRefunds(account, paymentRef) : payment
  if (!payment.complete || !refunds.complete) {
    env.log.warn(about, 'a refund the provider holds could not be read again')
    return 'unread'
  }
  const as = asWorker(env, row)
  const { result } = await applyService(
    env.pool,
    {
      type: 'payment.observe',
      paymentId: row.paymentId,
      providerKind: row.providerKind,
      providerPaymentRef: row.providerPaymentRef,
      capturedMinor: payment.value.capturedMinor,
      refunds: refunds.value.map((refund) => ({
        ref: refund.ref.provider,
        amountMinor: refund.amountMinor,
        failed: refund.failed,
        pending: refund.pending,
        ...(refund.restroRefundId === undefined ? {} : { restroRefundId: refund.restroRefundId }),
      })),
      // A card of a group payment has nowhere to keep a dispute (`payment.observe` refuses one).
      dispute: row.holdId === null ? payment.value.dispute : null,
      disputeDueAt: row.holdId === null ? payment.value.disputeDueAt : null,
    },
    as,
  )
  if (result.status !== 'accepted') {
    env.log.warn({ ...about, code: result.code }, "a held refund's reading was refused")
    return 'unread'
  }
  const isListed = (held: HeldRefund) =>
    refunds.value.some(
      (refund) =>
        refund.ref.provider === held.providerRefundRef || refund.restroRefundId === held.refundId,
    )
  for (const held of row.refunds) {
    const listed = isListed(held)
    if (listed && !held.untoldForADay) continue
    if (!listed) {
      env.log.warn(
        { ...about, refundId: held.refundId },
        'a refund the provider held is not on its list; it ends as not known',
      )
    }
    // Core looks again: nothing is said of one that this reading just showed made or failed.
    await applyService(
      env.pool,
      { type: 'payment.refund_held', refundId: held.refundId, listed },
      as,
    )
  }
  return 'read'
}

/**
 * Reads the cards whose hour has come, longest waiting first, for as long as `mayGoOn` says so after
 * the first. Never throws for what a provider causes.
 */
export async function readHeldRefunds(
  env: Env,
  deps: { readonly providers: ReadonlyMap<string, PaymentProvider> },
  times: HeldRefundTimes,
  mayGoOn: () => boolean,
  now: () => number = Date.now,
): Promise<{ read: number; unread: number }> {
  const did = { read: 0, unread: 0 }
  const named = await heldRefundReads(env.pool)
  for (const row of named.filter(({ removed }) => removed)) {
    try {
      await endUnread(env, row)
    } catch (error) {
      env.log.warn(
        { paymentId: row.paymentId, holdId: row.holdId, err: describeError(error) },
        'a refund at an account Restro was removed from could not be ended',
      )
    }
  }
  const rows = named.filter(({ removed }) => !removed)
  const keys = new Set(rows.map(keyOf))
  for (const key of times.keys()) if (!keys.has(key)) times.delete(key)
  for (const row of rows) {
    if (!times.has(keyOf(row))) times.set(keyOf(row), firstTime(row, now()))
  }
  const at = (row: HeldRefundRead) => times.get(keyOf(row)) ?? 0
  const due = rows.filter((row) => at(row) <= now()).sort((a, b) => at(a) - at(b))
  for (const row of due) {
    if (did.read + did.unread > 0 && !mayGoOn()) break
    times.set(keyOf(row), now() + HELD_REFUND_READ_EVERY_MS)
    const provider = deps.providers.get(row.providerKind)
    try {
      if (provider === undefined) {
        env.log.warn({ paymentId: row.paymentId }, 'no adapter reads a refund the provider holds')
        did.unread += 1
      } else did[await readOne(env, provider, row)] += 1
    } catch (error) {
      env.log.warn(
        { paymentId: row.paymentId, holdId: row.holdId, err: describeError(error) },
        'reading a refund the provider holds failed',
      )
      did.unread += 1
    }
  }
  return did
}
