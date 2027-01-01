// The door's counts of one service day (D144 §3, #408): what `service_day.close` writes into
// `service_days.totals` beside the night's other numbers, and what the end-of-night page counts
// live while the night runs. Read from the reservation rows only: no money in any of them, so they
// are for every reader of the night (D144). The definitions are D144's:
//
//   - arrived = a party that was seated (Seated, or Finished after it); blocks are never counted;
//   - no-show rate = no-shows ÷ (no-shows + bookings that arrived): reservations, not covers;
//     walk-ins and Not seated are out of both sides (a walk-in cannot fail to arrive, D138);
//   - covers = the party size of the parties that arrived; a cancelled, no-show or not-seated
//     party is not a cover;
//   - booked (`resBookings`, `resCoversBooked`) = what was promised and not called off: a cancelled
//     booking, a request and a declined request are out of both (#786). A request nobody accepted
//     was never promised (the night's end declines one, D138). Of the three, only a cancelled
//     booking is counted elsewhere, in `resCancelled`. A no-show and a party not seated stay in:
//     they were promised and did not come.
//
// The three definitions above are fixed here and nowhere else, and each has its reason, because a
// club must not read a different number from ours than from its last system (D144):
//   - the no-show rate leaves walk-ins out because one cannot fail to arrive, and Not seated out of
//     both sides because a party the night's end never seated was not a party that did not come
//     (D138). The two counts are stored (`resNoShows`, `resBookingsArrived`) and a reader divides:
//     a stored rate could not be summed over a month;
//   - covers are the seated, so a booked-but-absent party is never a cover (the two covers keys
//     differ on purpose: booked is what was promised and not called off, seated is what came);
//   - how long a party sat (`resSatSeconds`) is `seated_at → ended_at` of a Finished party, named as
//     itself and never "turn time" (that is the venue's setting for how long a table is held). A
//     party the night's sweep finished (`reservations.ended_by_night`) is left out: its end says
//     when the night ended, not when the party left, so it would measure a hostess forgetting.
//
// A row taken out of the book (`deleted_at`) is not counted. The numbers are plain scalars under
// `res*` keys of the totals object (jsonb: no schema change, D144). The medians are whole seconds
// rounded as `posAnswerSeconds` is, and are null where no party gave anything to measure: never 0.
// A night closed before a key existed lacks it, and a reader takes a missing key as unknown
// (`storedReservationDoor`), never 0.

import { type ReadTx, serviceDays } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import type { ServiceTx } from './definition'

/** The door's numbers of a night, as `service_days.totals` keeps them. */
export interface ReservationCounts {
  readonly resBookings: number
  readonly resWalkIns: number
  /** Parties that arrived, bookings and walk-ins. */
  readonly resArrived: number
  /** Of them, the bookings: the no-show rate's own denominator. */
  readonly resBookingsArrived: number
  readonly resNoShows: number
  readonly resCancelled: number
  readonly resNotSeated: number
  readonly resCoversBooked: number
  readonly resCoversSeated: number
}

/**
 * The rest of the door's numbers (#360). Medians are whole seconds, null with nothing to measure.
 * Only `resPrepayMinor` names money: `records.tips`, with the tips (D144).
 */
export interface ReservationDoor {
  readonly resBlocks: number
  /**
   * Bookings the guest was asked to prepay (`prepay_state` left `none`: asked, held, taken or let
   * go), or whose money staff put on the record another way (`prepay_method`, #583: cash, card,
   * bank transfer, which sets the state back to `none`).
   */
  readonly resPrepayAsked: number
  /**
   * Of them, the ones whose money was taken: our hold captured (`prepay_state = 'taken'`) or the
   * money on the record another way. Money given back later (`prepay_return`) is not counted off.
   */
  readonly resPrepayTaken: number
  /** What was taken, minor units of the venue's currency. */
  readonly resPrepayMinor: number
  /** How long parties sat: `seated_at → ended_at` of Finished parties the night did not end. */
  readonly resSatSeconds: number | null
  /** How late bookings were seated: `starts_at → seated_at`; negative when seated early. */
  readonly resLateSeconds: number | null
  /** How long walk-ins waited: `created_at → seated_at`. */
  readonly resWaitedSeconds: number | null
  /** How far ahead bookings were made: `created_at → starts_at`. */
  readonly resBookedAheadSeconds: number | null
  /** How long before its hour a booking was cancelled: `ended_at → starts_at`. */
  readonly resCancelLeadSeconds: number | null
}

export const RESERVATION_DOOR_KEYS = [
  'resBlocks',
  'resPrepayAsked',
  'resPrepayTaken',
  'resPrepayMinor',
  'resSatSeconds',
  'resLateSeconds',
  'resWaitedSeconds',
  'resBookedAheadSeconds',
  'resCancelLeadSeconds',
] as const satisfies readonly (keyof ReservationDoor)[]

/** Everything the reservation rows of a night give: what a close or a re-roll writes whole. */
export type ReservationDayNumbers = ReservationCounts & ReservationDoor

export const RESERVATION_COUNT_KEYS = [
  'resBookings',
  'resWalkIns',
  'resArrived',
  'resBookingsArrived',
  'resNoShows',
  'resCancelled',
  'resNotSeated',
  'resCoversBooked',
  'resCoversSeated',
] as const satisfies readonly (keyof ReservationCounts)[]

/** A booking whose money the venue has: our hold captured, or paid another way (#583). */
const PREPAY_TAKEN = sql.raw(
  `(prepay_state = 'taken' or (prepay_method is not null and prepay_method <> 'online'))`,
)

/** The door's counts of `day`, from the reservation rows. */
export async function reservationCounts(
  tx: Pick<ReadTx, 'execute'>,
  venueId: string,
  day: string,
): Promise<ReservationDayNumbers> {
  const result = await tx.execute<Record<keyof ReservationDayNumbers, string | null>>(sql`
    select
      count(*) filter (where kind = 'booking'
                         and status not in ('cancelled', 'requested', 'declined')) as "resBookings",
      count(*) filter (where kind = 'walk_in') as "resWalkIns",
      count(*) filter (where kind <> 'block' and status in ('seated', 'finished')) as "resArrived",
      count(*) filter (where kind = 'booking' and status in ('seated', 'finished'))
        as "resBookingsArrived",
      count(*) filter (where kind <> 'block' and status = 'no_show') as "resNoShows",
      count(*) filter (where kind <> 'block' and status = 'cancelled') as "resCancelled",
      count(*) filter (where kind <> 'block' and status = 'not_seated') as "resNotSeated",
      coalesce(sum(party_size) filter (where kind = 'booking'
                                         and status not in ('cancelled', 'requested', 'declined')), 0)
        as "resCoversBooked",
      coalesce(sum(party_size) filter (where kind <> 'block' and status in ('seated', 'finished')), 0)
        as "resCoversSeated",
      count(*) filter (where kind = 'block') as "resBlocks",
      count(*) filter (where kind = 'booking' and (prepay_state <> 'none' or prepay_method is not null))
        as "resPrepayAsked",
      count(*) filter (where kind = 'booking' and ${PREPAY_TAKEN}) as "resPrepayTaken",
      coalesce(sum(prepay_minor) filter (where kind = 'booking' and ${PREPAY_TAKEN}), 0)
        as "resPrepayMinor",
      round(percentile_cont(0.5) within group (order by extract(epoch from ended_at - seated_at))
        filter (where kind <> 'block' and status = 'finished' and not ended_by_night
                  and seated_at is not null and ended_at is not null))::text as "resSatSeconds",
      round(percentile_cont(0.5) within group (order by extract(epoch from seated_at - starts_at))
        filter (where kind = 'booking' and seated_at is not null))::text as "resLateSeconds",
      round(percentile_cont(0.5) within group (order by extract(epoch from seated_at - created_at))
        filter (where kind = 'walk_in' and seated_at is not null))::text as "resWaitedSeconds",
      round(percentile_cont(0.5) within group (order by extract(epoch from starts_at - created_at))
        filter (where kind = 'booking'))::text as "resBookedAheadSeconds",
      round(percentile_cont(0.5) within group (order by extract(epoch from starts_at - ended_at))
        filter (where kind = 'booking' and status = 'cancelled' and ended_at is not null))::text
        as "resCancelLeadSeconds"
    from restro.reservations
    where venue_id = ${venueId} and service_date = ${day} and deleted_at is null`)
  const row = result.rows[0]
  if (row === undefined) throw new Error('the reservation counts query returned no row')
  return Object.fromEntries(
    // A median with nothing to measure is null, never 0; every other column is a count or a sum.
    Object.entries(row).map(([key, value]) => [key, value === null ? null : Number(value)]),
  ) as unknown as ReservationDayNumbers
}

/**
 * The rest of the door as a closed day's totals hold it: a key the night's close never wrote (a
 * night closed before #360) is null, unknown, and the live count never fills the gap, as for the
 * funnel keys (#358). A stored median that is null stays null.
 */
export function storedReservationDoor(totals: Readonly<Record<string, unknown>>): ReservationDoor {
  return Object.fromEntries(
    RESERVATION_DOOR_KEYS.map((key) => {
      const value = totals[key]
      return [key, typeof value === 'number' && Number.isFinite(value) ? value : null]
    }),
  ) as unknown as ReservationDoor
}

/** The counts a closed day's totals hold, or null for a night closed before they were written. */
export function storedReservationCounts(
  totals: Readonly<Record<string, unknown>>,
): ReservationCounts | null {
  if (!RESERVATION_COUNT_KEYS.every((key) => typeof totals[key] === 'number')) return null
  return Object.fromEntries(
    RESERVATION_COUNT_KEYS.map((key) => [key, Number(totals[key])]),
  ) as unknown as ReservationCounts
}

/**
 * D144's no-show rate as a whole percentage (0–100), or null when no booking was due to arrive or
 * fail to (nothing to divide by).
 */
export function noShowRatePercent(counts: ReservationCounts): number | null {
  const due = counts.resNoShows + counts.resBookingsArrived
  return due === 0 ? null : Math.round((counts.resNoShows * 100) / due)
}

/**
 * The lock that orders every writer of one night's counts: `service_day.close` and the re-roll of
 * a closed night (`rerollClosedNights`) take it, held until their transaction ends. A Postgres
 * advisory lock, because the counts' row (`service_days`) does not exist before the close and so
 * cannot be locked by the two sides alike. The key is its own text (`restro:night-counts:…`),
 * hashed to 64 bits like the other advisory locks here (`restro:document:`, `restro:publish:`,
 * the worker's pull lock); `applyService` takes no advisory lock, and the migrate and roles
 * scripts hash a 32-bit name, so none of them shares this key's text.
 *
 * Why it is needed: a command's own reservation rows are invisible to a second command in flight
 * (read committed), so two re-rolls of one night, run side by side, would each count the other's
 * rows as they were and the later write would erase the earlier one's change. With the lock the
 * second re-roll waits for the first to commit and counts on top of it. It is taken after the
 * command's row locks and, for a re-roll across nights, in date order.
 */
export async function lockNightCounts(
  tx: Pick<ReadTx, 'execute'>,
  venueId: string,
  day: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${nightCountsLockKey(venueId, day)}, 0))`,
  )
}

/** The text `lockNightCounts` hashes: one key per venue and service date. */
export function nightCountsLockKey(venueId: string, day: string): string {
  return `restro:night-counts:${venueId}:${day}`
}

/**
 * A night that is written again is written whole (D144): each closed night among `nights` (the
 * ones the command says it wrote, `ServiceTx.touchNight`) gets all its `res*` keys counted afresh,
 * in the same transaction, and nothing else of its totals is touched. The nights come from the
 * command, never from a timestamp: which rows a count covers is not decided by comparing a column
 * to `now()`. A night not closed is left alone (the close counts it). Returns the nights re-rolled.
 */
export async function rerollClosedNights(
  stx: ServiceTx,
  nights: Iterable<string>,
): Promise<readonly string[]> {
  const rolled: string[] = []
  for (const day of [...new Set(nights)].sort()) {
    // Before looking at whether the night is closed: a close in flight finishes first, and the
    // night is then found closed.
    await lockNightCounts(stx.tx, stx.venueId, day)
    const [closed] = await stx.tx
      .select({ serviceDate: serviceDays.serviceDate })
      .from(serviceDays)
      .where(and(eq(serviceDays.venueId, stx.venueId), eq(serviceDays.serviceDate, day)))
    if (closed === undefined) continue
    const counts = await reservationCounts(stx.tx, stx.venueId, day)
    await stx.tx
      .update(serviceDays)
      .set({
        totals: sql`${serviceDays.totals} || ${JSON.stringify(counts)}::jsonb`,
        ...stx.provenance,
      })
      .where(and(eq(serviceDays.venueId, stx.venueId), eq(serviceDays.serviceDate, day)))
    rolled.push(day)
  }
  return rolled
}
