// The 48-hour warnings Tonight's "Needs you" lists (#583; spec #322, Implementation Decisions 4):
// a held prepayment whose request still waits for its answer, once the worker raised its warning
// (`prepayment.warn`, a `reservation.prepayment` → `warned` Log entry on that payment). It reads,
// never writes: the row goes away by itself once somebody answers, the card is let go, or the hold
// runs out (the list then reads "No longer paid" instead).
import { guests, logEntries, payments, type ReadTx, reservations } from '@restro/db'
import { and, asc, eq, exists, gt, isNull, sql } from 'drizzle-orm'

/** One warning: whose hold ends, and when. Every night ahead, not tonight's only. */
export interface PrepaymentWarning {
  readonly reservationId: string
  /** The party's name, or null where the booking has none. */
  readonly name: string | null
  /** The night the booking is for (`YYYY-MM-DD`). */
  readonly serviceDate: string
  /** The provider's own deadline for the hold. */
  readonly captureBefore: Date
}

/** The most warnings one read lists; more would be a screen nobody reads. */
const MAX_WARNINGS = 50

/** The open warnings of a venue at `now`, the soonest deadline first. */
export async function readPrepaymentWarnings(
  tx: ReadTx,
  venueId: string,
  now: Date,
): Promise<readonly PrepaymentWarning[]> {
  const rows = await tx
    .select({
      reservationId: reservations.id,
      partyLabel: reservations.partyLabel,
      guestName: guests.name,
      serviceDate: reservations.serviceDate,
      captureBefore: payments.captureBefore,
    })
    .from(reservations)
    .innerJoin(
      payments,
      and(
        eq(payments.tenantId, reservations.tenantId),
        eq(payments.id, reservations.prepayPaymentId),
        eq(payments.kind, 'prepayment'),
      ),
    )
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(reservations.venueId, venueId),
        eq(reservations.status, 'requested'),
        eq(reservations.prepayState, 'held'),
        isNull(reservations.deletedAt),
        isNull(reservations.prepayMethod),
        eq(payments.state, 'held'),
        gt(payments.captureBefore, now),
        exists(
          tx
            .select({ one: sql`1` })
            .from(logEntries)
            .where(
              and(
                eq(logEntries.reservationId, reservations.id),
                eq(logEntries.paymentId, payments.id),
                eq(logEntries.kind, 'reservation.prepayment'),
                eq(logEntries.toState, 'warned'),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(payments.captureBefore), asc(reservations.id))
    .limit(MAX_WARNINGS)
  return rows.flatMap((row) =>
    row.captureBefore === null
      ? []
      : [
          {
            reservationId: row.reservationId,
            name: row.partyLabel ?? row.guestName,
            serviceDate: row.serviceDate,
            captureBefore: row.captureBefore,
          },
        ],
  )
}
