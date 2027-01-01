// "Paid twice" (D221, #1465): a bill left open on the guests' own table after its money was taken
// turns out to be closed by another payment, cash for example. A manager says so and refunds the card.
// The payment stays `unconfirmed` with this reason: its close is not proven and never will be, and
// the receipt the till printed is the other payment's. So nobody brings a receipt for it and no
// refund of it asks for a storno. What is left to do is the full refund, which ends it.

import { payments } from '@restro/db'
import { sql } from 'drizzle-orm'

import { refundedInFull } from './refund-result'

/** The manager's answer, and the payment's reason from then on. */
export const PAID_TWICE = 'paid_twice'

/** The alert's mark: answered, and still on Tonight until the card is refunded in full. */
export const PAID_TWICE_DETAIL = 'paidTwice'

/** True for a payment answered "Paid twice", refunded or not. */
export const paidTwice = (payment: {
  readonly state: string
  readonly reason: string | null
}): boolean => payment.state === 'unconfirmed' && payment.reason === PAID_TWICE

/** `paidTwice` as a condition on `payments` rows. */
export const paidTwiceSql = sql<boolean>`(${payments.state} = 'unconfirmed'
  and coalesce(${payments.reason}, '') = ${PAID_TWICE})`

/** Answered "Paid twice" and all of it refunded: nothing is left to do about the payment. */
export const paidTwiceEnded = (
  payment: Parameters<typeof paidTwice>[0] & Parameters<typeof refundedInFull>[0],
): boolean => paidTwice(payment) && refundedInFull(payment)

/** `paidTwiceEnded` as a condition on `payments` rows. */
export const paidTwiceEndedSql = sql<boolean>`(${paidTwiceSql}
  and coalesce(${payments.capturedMinor}, 0) > 0
  and ${payments.refundedMinor} >= ${payments.capturedMinor})`
