// Whether a refund gives back money that a receipt covers (#1290). The storno is made for a receipt:
// where none was printed for a card's money, nobody is asked for one, whoever made the refund. One
// fact, for the lists, the alert, the storno's own command and the payment's refunded total.

import { paymentHolds, paymentRefunds, payments, type ReadTx } from '@restro/db'
import { and, eq, exists, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'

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
 * `noReceiptFor` for a list of refunds: a select that joins each refund's payment. A refund of no
 * card is of the whole payment, whose receipt was printed.
 */
export function refundHasNoReceipt(tx: ReadTx) {
  return sql<boolean>`${exists(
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
  )}`
}
