// The 48-hour warnings Tonight's "Needs you" lists (#583; spec #322, Implementation Decisions 4):
// a held prepayment whose request still waits for its answer, once the worker raised its warning
// (`prepayment.warn`, a `reservation.prepayment` → `warned` Log entry on that payment). It reads,
// never writes: the row goes away by itself once somebody answers, the card is let go, or the hold
// runs out (the list then reads "No longer paid" instead).
import { guests, logEntries, payments, type ReadTx, reservations } from '@restro/db'
import { and, asc, eq, exists, gt, inArray, isNull, sql } from 'drizzle-orm'

/** The booking a prepayment's alert is about (#657), as Tonight's row names it. */
export interface AlertBooking {
  readonly reservationId: string
  /** The party's name; null where it has none, or the reader may not see names. */
  readonly name: string | null
  /** The night the booking is for (`YYYY-MM-DD`): the row opens that night's reservations. */
  readonly serviceDate: string
}

/**
 * The bookings of these reservation ids at the venue, by id: what a prepayment's alert names on
 * Tonight (#657), its party and night. `names` false leaves the name out (a role that does not work
 * the booking book sees the money, never who).
 */
export async function readAlertBookings(
  tx: ReadTx,
  venueId: string,
  reservationIds: readonly string[],
  names: boolean,
): Promise<ReadonlyMap<string, AlertBooking>> {
  const found = new Map<string, AlertBooking>()
  if (reservationIds.length === 0) return found
  const rows = await tx
    .select({
      reservationId: reservations.id,
      partyLabel: reservations.partyLabel,
      guestName: guests.name,
      serviceDate: reservations.serviceDate,
    })
    .from(reservations)
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(reservations.venueId, venueId),
        inArray(reservations.id, [...new Set(reservationIds)]),
      ),
    )
  for (const row of rows) {
    found.set(row.reservationId, {
      reservationId: row.reservationId,
      name: names ? (row.partyLabel ?? row.guestName) : null,
      serviceDate: row.serviceDate,
    })
  }
  return found
}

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
