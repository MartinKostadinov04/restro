/**
 * What the Log keeps of a card charged after its payment had ended (#1290, D213), and where a
 * booking stands by it. Read only: `late-answer.ts` writes these entries. Apart from it so that the
 * booking's own commands can ask without a circle of imports.
 */
import { logEntries, payments, type ReadTx } from '@restro/db'
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'

export const LATE_ANSWER_KIND = 'payment.late_answer'
/** *Backend*: the provider has given a late charge back in full, which the payment's row can't keep. */
export const LATE_CHARGE_RETURNED_KIND = 'payment.late_charge_returned'
/** *Backend*: on those entries, the card of a group payment that was charged. */
export const LATE_HOLD_DETAIL = 'holdId'
/** *Backend*: on a booking's late charge, that its prepayment was already paid in another way. */
export const LATE_PAID_ALREADY_DETAIL = 'paidAlready'

/**
 * Which cards' late charges still stand, from a payment's entries oldest first: each card charged
 * late, but those the provider gave back in full. Where such a refund fails later, the charge stands
 * again.
 */
export function standingCharges(
  entries: readonly {
    readonly kind: string
    readonly toState: string | null
    readonly holdId: string | null
  }[],
): ReadonlySet<string | null> {
  const standing = new Set<string | null>()
  for (const { kind, toState, holdId } of entries) {
    if (kind === LATE_CHARGE_RETURNED_KIND && toState === 'returned') standing.delete(holdId)
    else if (toState === 'charged') standing.add(holdId)
  }
  return standing
}

/** A booking whose prepayment was charged after it had ended. */
export interface BookingLateCharge {
  /** The prepayments whose late charge still stands, oldest first. */
  readonly standing: readonly string[]
  /** True where the prepayment is paid once more beside a charge that stands. */
  readonly twice: boolean
  /** The prepayments whose late charge the provider gave back in full, with how much. */
  readonly returned: ReadonlyMap<string, { readonly minor: number; readonly currency: string }>
}

/** How a late charge bears on where the booking's prepayment stands (`prepaymentLife`). */
export type LateChargeFact = 'standing' | 'returned' | null

/**
 * That fact for a booking whose prepayment is `paymentId`: any of its prepayments charged late
 * counts while the charge stands, a charge given back only for the prepayment it was of.
 */
export function lateChargeFact(
  late: BookingLateCharge | undefined,
  paymentId: string | null,
): LateChargeFact {
  if (late === undefined) return null
  if (late.standing.length > 0) return 'standing'
  return paymentId !== null && late.returned.has(paymentId) ? 'returned' : null
}

/**
 * The late charges of these bookings, in one statement however many they are, and one more only
 * where a charge stands. A booking without any is not in the answer.
 */
export async function bookingLateCharges(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  reservationIds: readonly string[],
): Promise<ReadonlyMap<string, BookingLateCharge>> {
  if (reservationIds.length === 0) return new Map()
  const entries = await tx
    .select({
      reservationId: logEntries.reservationId,
      paymentId: logEntries.paymentId,
      kind: logEntries.kind,
      toState: logEntries.toState,
      details: logEntries.details,
    })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        inArray(logEntries.reservationId, [...reservationIds]),
        inArray(logEntries.kind, [LATE_ANSWER_KIND, LATE_CHARGE_RETURNED_KIND]),
      ),
    )
    .orderBy(asc(logEntries.seq))
  const found = new Map<
    string,
    {
      standing: Set<string>
      paidAlready: Set<string>
      returned: Map<string, { minor: number; currency: string }>
    }
  >()
  for (const { reservationId, paymentId, kind, toState, details } of entries) {
    if (reservationId === null || paymentId === null) continue
    const its = found.get(reservationId) ?? {
      standing: new Set(),
      paidAlready: new Set(),
      returned: new Map(),
    }
    if (kind === LATE_CHARGE_RETURNED_KIND && toState === 'returned') {
      its.standing.delete(paymentId)
      its.returned.set(paymentId, {
        minor: Number(details.refundedMinor),
        currency: String(details.currency),
      })
    } else if (toState === 'charged') {
      its.standing.add(paymentId)
      its.returned.delete(paymentId)
      if (details[LATE_PAID_ALREADY_DETAIL] === true) its.paidAlready.add(paymentId)
    } else continue
    found.set(reservationId, its)
  }
  const standing = [...found].filter(([, its]) => its.standing.size > 0).map(([id]) => id)
  const again = new Set(
    standing.length === 0
      ? []
      : (
          await tx
            .select({ id: payments.reservationId })
            .from(payments)
            .where(
              and(
                eq(payments.venueId, venueId),
                inArray(payments.reservationId, standing),
                eq(payments.kind, 'prepayment'),
                gt(payments.capturedMinor, sql`coalesce(${payments.refundedMinor}, 0)`),
              ),
            )
        ).map(({ id }) => id),
  )
  return new Map(
    [...found].map(([id, its]) => [
      id,
      {
        standing: [...its.standing],
        twice:
          its.standing.size > 1 ||
          (its.standing.size === 1 &&
            (again.has(id) || [...its.standing].some((one) => its.paidAlready.has(one)))),
        returned: its.returned,
      },
    ]),
  )
}

/** `lateChargeFact` of one booking, read in the command's own transaction. */
export async function lateChargeOf(
  stx: { readonly tx: Pick<ReadTx, 'select'>; readonly venueId: string },
  reservationId: string,
  paymentId: string | null,
): Promise<LateChargeFact> {
  const late = await bookingLateCharges(stx.tx, stx.venueId, [reservationId])
  return lateChargeFact(late.get(reservationId), paymentId)
}
