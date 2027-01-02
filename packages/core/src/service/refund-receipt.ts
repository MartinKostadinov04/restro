// Whether a refund gives back money that a receipt covers (#1290). The storno is made for a receipt:
// where none was printed for a card's money, nobody is asked for one, whoever made the refund. One
// fact, for the lists, the alert, the storno's own command and the payment's refunded total.
//
// Beside it: whether anybody knows yet that a receipt was printed (`receiptNotKnown`). While nobody
// does, staff are asked for a storno only if one was, and may record that none was.

import { paymentHolds, paymentRefunds, payments, type ReadTx } from '@restro/db'
import { and, eq, exists, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm'

import { PAID_TWICE, paidTwiceSql } from './paid-twice'
import { chargedAfterLetGo } from './pay'
import { UNDONE_REASONS } from './pay-route'

/**
 * The states of a group payment that is over and took nothing for its bill (`captured_minor` is
 * null). One that is `isolated` is on its way there where its lines go back (`UNDONE_REASONS`).
 */
const TOOK_NOTHING = [
  'cancelling',
  'released',
  'stranded',
  'not_charged',
  'outcome_unknown',
] as const

type PaymentTaking = Pick<typeof payments.$inferSelect, 'state' | 'reason' | 'capturedMinor'>
/**
 * The states in which a payment at a table has its receipt: the till closed the bill (proven, or a
 * manager took it on themselves), or only the capture after that close failed.
 */
const CLOSED_ON_TILL = ['closed', 'captured', 'capture_failed'] as const

/** The answers to an unconfirmed close that say what the receipt is for. */
const RECEIPT_ANSWERS = ['receipt_printed', PAID_TWICE] as const

type PaymentReceipt = Pick<
  typeof payments.$inferSelect,
  'kind' | 'state' | 'reason' | 'receiptNumber' | 'receiptBroughtAt'
>
type CardTaken = Pick<typeof paymentHolds.$inferSelect, 'state' | 'reason'>

/**
 * True where a card of a group payment was charged and no receipt covers its money: it was let go
 * before (`chargedAfterLetGo`), or its share ended without closing its bill. False for a card not
 * charged, and while the share may still close its bill with that card on the receipt.
 */
export function noReceiptFor(payment: PaymentTaking, hold: CardTaken): boolean {
  if (chargedAfterLetGo(hold)) return true
  if (hold.state !== 'captured' || payment.capturedMinor !== null) return false
  return payment.state === 'isolated'
    ? UNDONE_REASONS.includes(payment.reason ?? '')
    : (TOOK_NOTHING as readonly string[]).includes(payment.state)
}

/**
 * `noReceiptFor` for a list of refunds: a select that joins each refund's payment. False for a
 * refund of no card, which goes on asking for its storno. True for every refund of a payment answered
 * "Paid twice": the receipt is for the other payment (`paidTwice`).
 */
export function refundHasNoReceipt(tx: ReadTx) {
  return sql<boolean>`(${paidTwiceSql} or ${exists(
    tx
      .select({ one: sql`1` })
      .from(paymentHolds)
      .where(
        and(
          eq(paymentHolds.id, paymentRefunds.holdId),
          eq(paymentHolds.state, 'captured'),
          or(
            isNotNull(paymentHolds.reason),
            and(
              isNull(payments.capturedMinor),
              or(
                inArray(payments.state, [...TOOK_NOTHING]),
                and(eq(payments.state, 'isolated'), inArray(payments.reason, [...UNDONE_REASONS])),
              ),
            ),
          ),
        ),
      ),
  )})`
}

/**
 * Whether the storno of a refund of Restro's own is made already: an earlier refund of the same
 * payment, line and card had its storno and then didn't go through, and this one gives back the same
 * money. One storno stands for it, so nobody is asked for a second (#1412). Not where the earlier one
 * was of less money. A refund made in the provider's dashboard is of no line: it asks for its own.
 * The outer refund goes by its table's name, so the rule holds in a select of that table alone.
 */
export const stornoCoveredSql = sql<boolean>`("payment_refunds"."origin" = 'line'
  and "payment_refunds"."failed_at" is null
  and exists (select 1 from ${paymentRefunds} r
    where r.payment_id = "payment_refunds"."payment_id" and r.origin = 'line'
      and r.line_position is not distinct from "payment_refunds"."line_position"
      and r.hold_id is not distinct from "payment_refunds"."hold_id"
      and r.id <> "payment_refunds"."id"
      and r.failed_at is not null and r.storno_at is not null
      and r.amount_minor >= "payment_refunds"."amount_minor"))`

/** Whether a refund owes no storno: no receipt covers its money, or the storno is made already. */
export function refundOwesNoStorno(tx: ReadTx) {
  return sql<boolean>`(${refundHasNoReceipt(tx)} or ${stornoCoveredSql})`
}

/**
 * True while nobody knows whether a receipt was printed for a payment (#1290): the card was charged
 * and the till has not proven the close, or a booking's prepayment has no receipt yet. A manager's
 * "Receipt printed" is proof, and "Paid twice" says whose the receipt is. It turns false by itself
 * once a receipt is known, so a recorded "No receipt was printed" counts only while this holds and
 * never hides a storno that is needed. A song's payment has no receipt at all and is never asked
 * about.
 */
export function receiptNotKnown(payment: PaymentReceipt): boolean {
  if (payment.kind === 'song_request' || payment.receiptNumber !== null) return false
  if (payment.kind === 'prepayment') return payment.receiptBroughtAt === null
  if ((CLOSED_ON_TILL as readonly string[]).includes(payment.state)) return false
  return !(
    payment.state === 'unconfirmed' &&
    (RECEIPT_ANSWERS as readonly (string | null)[]).includes(payment.reason)
  )
}

/** `receiptNotKnown` for a select that joins each refund's payment. */
export const receiptNotKnownSql = sql<boolean>`(${payments.kind} <> 'song_request'
  and ${payments.receiptNumber} is null
  and case when ${payments.kind} = 'prepayment' then ${payments.receiptBroughtAt} is null
    else ${notInArray(payments.state, [...CLOSED_ON_TILL])}
      and not (${payments.state} = 'unconfirmed'
        and ${inArray(sql`coalesce(${payments.reason}, '')`, [...RECEIPT_ANSWERS])}) end)`
