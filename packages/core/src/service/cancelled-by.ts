// Who cancelled a table's payment (#1290). The stored reason `cancelled` does not say it: a guest's own
// cancel, staff's "Cancel sharing" (`share.cancel`) and the reason a card falls back to when none was
// kept all store the same code. The Log's entry of the cancel names its actor, so it is read there, for
// a whole page at once. Where nothing proves who it was, nobody is said to have cancelled.
import { logEntries, type ReadTx } from '@restro/db'
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm'

import { type Who, whoOf } from './staff-names'

/** The reason that says who cancelled only together with this module. */
export const CANCELLED = 'cancelled'

export interface Cancel {
  readonly cancelledBy: 'guest' | 'staff'
  /** The person who pressed it; null for a guest, and for a person the venue no longer knows. */
  readonly by: Who | null
}

export interface Cancels {
  /** `shared`: whether it is a group payment; null where the payment itself is not kept any more. */
  payment(paymentId: string, shared: boolean | null): Cancel | null
  /** One guest's card of a group payment. */
  card(paymentId: string, holdId: string): Cancel | null
}

const GUEST: Cancel = { cancelledBy: 'guest', by: null }

/** The first cancel the Log keeps of each of these payments and of each of their cards. */
export async function cancelsOf(
  tx: ReadTx,
  venueId: string,
  paymentIds: readonly string[],
): Promise<Cancels> {
  const rows =
    paymentIds.length === 0
      ? []
      : await tx
          .select({
            seq: logEntries.seq,
            kind: logEntries.kind,
            paymentId: logEntries.paymentId,
            holdId: sql<string | null>`${logEntries.details}->>'holdId'`,
            actor: logEntries.actor,
          })
          .from(logEntries)
          .where(
            and(
              eq(logEntries.venueId, venueId),
              inArray(logEntries.paymentId, [...new Set(paymentIds)]),
              inArray(logEntries.kind, ['payment.state', 'payment.hold']),
              // A cancel after a card was charged keeps the group payment's own reason and says the
              // cancel as its cause.
              or(
                eq(logEntries.reason, CANCELLED),
                sql`${logEntries.details}->>'cause' = ${CANCELLED}`,
              ),
            ),
          )
          .orderBy(asc(logEntries.seq))
  type First = Pick<(typeof rows)[number], 'seq' | 'actor'>
  const ofPayment = new Map<string, First>()
  const ofCard = new Map<string, First>()
  for (const row of rows) {
    const [first, id] =
      row.kind === 'payment.state' ? [ofPayment, row.paymentId] : [ofCard, row.holdId]
    if (id !== null && !first.has(id)) first.set(id, row)
  }
  const names = await whoOf(
    tx,
    [...ofPayment.values(), ...ofCard.values()].map((first) => first.actor),
  )
  const saidBy = (first: First | undefined): Cancel | null => {
    if (first === undefined) return null
    if (first.actor === 'guest') return GUEST
    // The worker ends what somebody else cancelled, and Restro's team is not the venue.
    if (!/^(staff|user):/.test(first.actor)) return null
    return { cancelledBy: 'staff', by: names.get(first.actor) ?? null }
  }
  return {
    // Only a guest can cancel a payment of one phone, and the Log does not always hold that step.
    payment: (id, shared) => (shared === null ? null : shared ? saidBy(ofPayment.get(id)) : GUEST),
    card: (paymentId, holdId) => {
      const own = ofCard.get(holdId)
      const whole = ofPayment.get(paymentId)
      const said = saidBy(own)
      // A card let go before the cancel was not let go by it.
      if (said !== null || (own !== undefined && (whole === undefined || own.seq < whole.seq))) {
        return said
      }
      const all = saidBy(whole)
      return all?.cancelledBy === 'staff' ? all : null
    },
  }
}
