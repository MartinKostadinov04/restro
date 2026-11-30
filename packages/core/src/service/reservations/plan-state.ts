// What one spot on the floor plan reads as (ticket #327; D134, D135, D137, D141). Pure: no I/O and
// no clock of its own — the caller injects `now`, as every rule module here does.
//
// **A spot's state is never stored.** It is derived, every time, from the reservations that hold
// it and from nothing else: there is no column on `spots` saying free or taken, and a screen that
// wanted one would have two answers to the same question the first time a write went half way.
//
// **The bill is not in it** (D134, log 1.44). Nothing here reads a bill, a payment, a sent order
// or whether a table is open for phones: a POS bill closing changes nothing, a party whose bill
// closed still reads Sitting, and its spots stay held until the night's end or until staff free
// them. A spot never reads free because a bill went away, and a spot never reads taken because one
// is open.
//
// **Open for phones is not occupied** (walk P21, #419), with one exception (#446). Tonight's "Open all" opens every table in
// the house, so a state drawn from it called the whole room busy and sent staff to a plan in which
// nothing meant anything. A spot reads busy only because a party is sitting at it, which is a
// reservation row — a booking marked present, or a walk-in sat down — and nothing else. A table
// opened for guests who walked up with no one put on the book reads Free here; the hostess sees
// those guests on Tonight, and seating onto them is the door's same-company question (D122).
// The exception: a spot nothing holds reads Busy when its table's open sitting has something on
// it, a sent order or lines in the bag — the very fact the door's same-company question asks. P21
// was about a table merely open; a table with an order on it is in use whatever the book says, and
// a hostess who read Free there would seat a party onto it. A hold always wins over it, a night
// that has passed never reads it, and the caller passes the fact in: this module reads nothing.
//
// The holds themselves are the overlap rule's (`overlap.ts`): `holdsSpotNow` answers whether anyone
// is **on** a spot at a moment, which is the plan's question — not `spotConflict`, which answers
// whether a stretch may still be booked. It is the same function seating asks (ticket #329), so a
// spot the plan calls Sitting is exactly a spot nobody else can be seated on.

import { holdsSpotNow, type Stretch } from './overlap'
import type { ReservationKind, ReservationStatus } from './status'

/**
 * What a spot reads as tonight. Each one is a word on the screen and a line in the legend, never a
 * colour on its own (D134, log 13.11): the person reading the plan is a hostess at 02:00 under
 * club lighting.
 */
export const SPOT_STATES = [
  /** Nobody holds it at this moment, and its table has no order on it. */
  'free',
  /**
   * Nobody holds it, but its table's open sitting has something on it: a sent order or lines in
   * the bag (#446). Tonight only, and a hold always wins over it.
   */
  'busy',
  /** A booking holds it: the party is expected and nobody is there yet. */
  'held',
  /** A party is at it. */
  'sitting',
  /** A booking is past its hour and nobody has marked the party present (D135). */
  'late',
  /** Kept out of use by a block (D137): a reservation of the block kind, with a reason. */
  'blocked',
] as const

/** One spot state. */
export type SpotState = (typeof SPOT_STATES)[number]

/**
 * One reservation's hold on one spot, as the plan reads it: the overlap rule's stretch, plus what
 * kind of line it is and who it is, so the spot's sheet can say "who is sitting in it now, who
 * booked it and from when".
 */
export interface SpotHoldFact {
  readonly reservationId: string
  readonly kind: ReservationKind
  readonly status: ReservationStatus
  /** From when to when it holds the spot (the turn time's, or the end staff set). */
  readonly stretch: Stretch
  /** The reservation carries an end time of its own, so a seated party's hold ends at it. */
  readonly ownEnd: boolean
  /** The hour the party is expected, which is what the sheet says ("booked from 23:00"). */
  readonly startsAt: Date
  /** When the party was marked present; null for one that never arrived, and for a block. */
  readonly seatedAt: Date | null
  /** The guest's name, or the name on the book; null for a walk-in nobody named, and for a block. */
  readonly name: string | null
  readonly partySize: number | null
  /** A block's reason, as its code (D135: only blocking requires one). */
  readonly reason: string | null
  /** A block with no until date, which stays on until somebody lifts it (D137). */
  readonly openEnded: boolean
}

/**
 * Whether a hold covers a moment: the overlap rule's `holdsSpotNow`, which is the same question
 * seating asks (ticket #329), so the plan and the seat tap can never disagree about who is on a
 * spot. Kept as a name of its own because the plan reads it in three places below.
 */
export function holdCoversAt(hold: SpotHoldFact, now: Date): boolean {
  return holdsSpotNow(hold, now)
}

/**
 * How long after its hour a party nobody marked present reads as late (D135: it is warned, and
 * nothing is freed by itself). Fifteen minutes is the grace the trade keeps — the window a
 * restaurant holds a table before it calls the booking late — so a hostess is not told at
 * 23:00:30 that the 23:00 party is late while they are still at the door. The night's list reads
 * the same value from here, so the list and the plan never call one party two things.
 */
export const LATE_AFTER_MINUTES = 15

/** True when a hold is a party past its hour that nobody has marked present. */
export function isLateHold(hold: SpotHoldFact, now: Date, afterMinutes = LATE_AFTER_MINUTES) {
  if (hold.kind === 'block' || hold.status !== 'reserved') return false
  return hold.startsAt.getTime() + afterMinutes * 60_000 <= now.getTime()
}

/** What else the plan knows about a spot, beside the reservations holding it. */
export interface SpotStateOptions {
  readonly afterMinutes?: number
  /**
   * The spot's table has an order on it in its open sitting (#446). Only a spot no hold covers
   * reads it, as Busy instead of Free.
   */
  readonly tableHasOrder?: boolean
}

/**
 * What a spot reads as at a moment, out of the holds on it. A block cannot sit on top of a party —
 * the overlap rule refuses one where a party already holds the spot — so the order below never has
 * to choose between a block and the people at the table; it is written down all the same, because
 * a reader of the screen must be able to say why a spot shows the word it shows.
 */
export function spotStateAt(
  holds: readonly SpotHoldFact[],
  now: Date,
  options: SpotStateOptions = {},
): SpotState {
  const afterMinutes = options.afterMinutes ?? LATE_AFTER_MINUTES
  const covering = holds.filter((hold) => holdCoversAt(hold, now))
  if (covering.some((hold) => hold.kind === 'block')) return 'blocked'
  if (covering.some((hold) => hold.status === 'seated')) return 'sitting'
  if (covering.some((hold) => isLateHold(hold, now, afterMinutes))) return 'late'
  if (covering.length > 0) return 'held'
  return options.tableHasOrder === true ? 'busy' : 'free'
}

/**
 * What a spot reads as on a night that has passed (D141, 9.21: a month of plans is readable). A
 * night that is over has no "now" to ask about, so the question becomes what the spot was used for
 * that night: a spot a party sat at reads Sitting, one only ever booked reads Held, one a block
 * kept out reads Blocked, and one nothing touched reads Free. Late is a state of the night in
 * progress and never appears here — by the morning, a party that never came is a no-show on the
 * list, and the spot was simply held.
 */
export function spotStateOfNight(holds: readonly SpotHoldFact[]): SpotState {
  // A line called off held nothing: a booking the guest cancelled, a request the venue declined
  // (#578) and a block somebody lifted all leave the night as if the spot had been free (the Log
  // still says they were there).
  const real = holds.filter((hold) => hold.status !== 'cancelled' && hold.status !== 'declined')
  if (real.some((hold) => hold.kind === 'block')) return 'blocked'
  if (real.some((hold) => hold.status === 'seated' || hold.seatedAt !== null)) return 'sitting'
  return real.length > 0 ? 'held' : 'free'
}

/** The hold that explains a spot's state: what the sheet names first. */
export function leadingHold(
  holds: readonly SpotHoldFact[],
  state: SpotState,
  now: Date,
  afterMinutes = LATE_AFTER_MINUTES,
): SpotHoldFact | null {
  const covering = holds.filter((hold) => holdCoversAt(hold, now))
  const pick =
    state === 'blocked'
      ? covering.find((hold) => hold.kind === 'block')
      : state === 'sitting'
        ? covering.find((hold) => hold.status === 'seated')
        : state === 'late'
          ? covering.find((hold) => isLateHold(hold, now, afterMinutes))
          : covering[0]
  return pick ?? null
}

/**
 * The order spots are listed in: the way a hostess counts them — each run of digits compares as a
 * whole number (2 before 10, and «25.1» as 25, then 1), letters as the venue's words — so 1, 2, 10,
 * 11, 101, and named spots after the numbered ones (S5 of the 11-18 screen round). Done here
 * rather than in SQL, whose text order puts 101 before 11. The collation is Bulgarian because the
 * names are the venue's own words; numbers sort the same in any language.
 */
const SPOT_NAME_ORDER = new Intl.Collator('bg', { numeric: true, sensitivity: 'base' })

const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Compares two spot names in that order. Names the collation counts as equal («маса 1» and
 * «Маса 1», «01» and «1») fall back to the exact name, so the order is the same on every read.
 */
export function compareSpotNames(a: string, b: string): number {
  return SPOT_NAME_ORDER.compare(a, b) || byCodeUnits(a, b)
}

/** Spots in that order, and two of the very same name by their id: one order, every read. */
export function compareSpots(
  a: { readonly name: string; readonly id: string },
  b: { readonly name: string; readonly id: string },
): number {
  return compareSpotNames(a.name, b.name) || byCodeUnits(a.id, b.id)
}
