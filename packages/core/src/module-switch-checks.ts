// What a venue's module switch (D155, #461) reads of the night and the book before switching a
// module off: the open tables and the sent orders waiting for their answer, the booking page's
// switch, and the parties still to come. Service tables, read only: `setModules` in core/apply
// calls these inside its own transaction, under the venue's lock, and core/apply itself names no
// service table (the write-target guard). Like `connectors/till-venues`, a reader under the
// caller's transaction.
// Read-only checks for setModules, never a writer (rule 1).
import { type ReadTx, reservationSettings, reservations, sentOrders, sittings } from '@restro/db'
import { and, eq, gte, inArray, isNull, ne } from 'drizzle-orm'
import { z } from 'zod'

/** A sent order's states that still wait for the POS or for staff: neither added nor not sent. */
const AWAITING_ANSWER = ['waiting', 'sending', 'checking', 'awaiting_approval', 'unconfirmed']

/**
 * Whether the night still has work only Tonight's screens can finish: a table open (a sitting not
 * ended) or a sent order not answered. Switching Ordering off would refuse the commands that close
 * them.
 */
export async function tonightsWorkOpen(tx: ReadTx, venueId: string): Promise<boolean> {
  const [sitting] = await tx
    .select({ id: sittings.id })
    .from(sittings)
    .where(and(eq(sittings.venueId, venueId), isNull(sittings.endedAt)))
    .limit(1)
  if (sitting !== undefined) return true
  const [sent] = await tx
    .select({ id: sentOrders.id })
    .from(sentOrders)
    .where(and(eq(sentOrders.venueId, venueId), inArray(sentOrders.state, AWAITING_ANSWER)))
    .limit(1)
  return sent !== undefined
}

/** The part of the stored online settings this reads. */
const BookingPageSchema = z.object({ bookingPage: z.unknown() }).partial()

/**
 * Whether the venue's booking page takes requests: the reservation settings' `online.bookingPage`.
 * Read as `bookingPage === true` whatever else the object holds, the cautious answer: a page that
 * might be on is turned off first (the switch on the Reservations screen rewrites it whole).
 */
export async function bookingPageTakesRequests(tx: ReadTx, venueId: string): Promise<boolean> {
  const [row] = await tx
    .select({ online: reservationSettings.online })
    .from(reservationSettings)
    .where(eq(reservationSettings.venueId, venueId))
  const parsed = BookingPageSchema.safeParse(row?.online)
  return parsed.success && parsed.data.bookingPage === true
}

/** The statuses of a party still to come or still here: not ended, not declined. */
const STILL_TO_COME = ['requested', 'reserved', 'waiting', 'seated'] as const

/**
 * Whether the venue has a party (a booking or a walk-in, not a block) on tonight's service day or
 * a later one that has not ended, and was not taken out of the book.
 */
export async function bookingsToCome(tx: ReadTx, venueId: string, today: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: reservations.id })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, venueId),
        gte(reservations.serviceDate, today),
        ne(reservations.kind, 'block'),
        inArray(reservations.status, [...STILL_TO_COME]),
        isNull(reservations.deletedAt),
      ),
    )
    .limit(1)
  return row !== undefined
}
