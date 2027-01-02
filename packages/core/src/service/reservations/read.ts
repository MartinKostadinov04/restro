// The read side of the hostess's night (ticket #326; D135, D138, D140, D141): one night's
// reservations in arrival order with their counts, the nights that hold something, and one
// reservation with everything about it and its history from the Log.
//
// Read-only on `withTenant`: nothing here writes, no POS is called, and the actor's own grants
// decide what is read at all — a screen a role may not open is refused `permission_denied`, never
// emptied. Our own ids and public fields only (rule 3).
//
// Three things the night's list is **not**:
// - It is not the plan. Blocks (`kind = 'block'`) are nobody at a table — no name, no party size,
//   no arrival — so they belong to the plan screen (ticket #327) and are left out of the arrival
//   list and of its counts.
// - It is not the booking book's history. A line taken out of the book (`deleted_at`) is gone from
//   every list (D135); the Log still names what was there.
// - It writes nothing. Whether a night may be written is read here and said on the screen
//   (`writable`), and every command checks it again through `nightWritable` (rule 1).

import {
  areas,
  type DbPool,
  guests,
  logEntries,
  payments,
  type ReadTx,
  reservationNights,
  reservationSettings,
  reservationSpots,
  reservations,
  spots,
  staffMembers,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { PERMISSION_KEYS, PERMISSION_LIST, type VenueKey } from '../../access'
import type { PayRule } from '../../pay-first-settings'
import { readPayFirstSettings } from '../../pay-first-settings'
import { actorText } from '../context'
import { endedMoneyOf } from '../ended-money'
import {
  type BookingLateCharge,
  bookingLateCharges,
  type LateChargeFact,
  lateChargeFact,
} from '../late-charge'
import {
  open,
  type Reader,
  type ReadInput,
  type TonightRefusal,
  type Who,
  whoOf,
} from '../night-read'
import { type CardsStopped, hasPaymentAccount, readPayingNow } from '../paying-problem'
import { becauseOf, type PaymentBecause } from '../payment-because'
import { type PaymentLookKind, paymentLook } from '../payment-look'
import { NOT_ENDED_KIND, TEAM_TOLD_KIND } from '../payment-trace'
import { type ReservationMoneyRead, readMoney } from './money'
import { readOnlineSettings } from './online-settings'
import { type PayRuleBeaten, payRuleBeatenAt, storedPayRule } from './pay-rule'
import { compareSpotNames, LATE_AFTER_MINUTES } from './plan-state'
import { prepaymentNotTaken, prepaymentUnresolvedFrom } from './prepayment'
import {
  type AccessLostEnding,
  accessLostEnding,
  confirmOffersLink,
  type PrepaymentLife,
  paidInCashOffered,
  paymentLinkOffered,
  prepaymentLife,
  prepaymentUnresolved,
  prepaymentWanted,
  recordMoneyOffered,
} from './prepayment-life'
import { nightWritable, type ReservationRefusal } from './rows'
import {
  endedByNightEnd,
  RESERVATION_STATUSES,
  type ReservationKind,
  type ReservationStatus,
  UNDONE_ARRIVAL_REASON,
} from './status'
import { reservationVersion } from './version'
import { type WaitingPartyRead, waitingParties } from './waiting-read'

/** Why one of these reads was refused. */
export type ReservationReadRefusal = TonightRefusal

/**
 * How long after its hour a party nobody marked present reads as late. One value for the list and
 * for the plan, so the two never disagree: it lives in `plan-state.ts`, which is pure.
 */
export { LATE_AFTER_MINUTES } from './plan-state'

/** How many deleted lines of one night the bin shows at most. */
export const MAX_BIN_ROWS = 100

/** How many nights of one venue one read returns at most. */
export const MAX_NIGHT_ROWS = 500

/** How many nights the picker is told hold something, in each direction. */
export const LISTED_NIGHTS = 120

/** What the hostess's screens need of the actor, without reading a night. */
export interface ReservationAccess {
  readonly venue: Reader['venue']
  /** What they hold of the reservations' own permissions (D212): what a screen offers. */
  readonly keys: readonly VenueKey[]
  /** A shared device's own account: a person's PIN names who writes (D141). */
  readonly device: boolean
  /** The venue's current service day (D45). */
  readonly today: string
  /** The venue switched on writing a night that has passed (D135); false with no settings yet. */
  readonly editPastNights: boolean
  /** A booking taken by hand needs a phone (D135, the settings switch); true until it is turned off. */
  readonly phoneRequired: boolean
  /**
   * Card payments are stopped at the venue now (#1290). Only the views carry it (the night's list,
   * the floor plan, the guest list); absent elsewhere, and null while cards flow.
   */
  readonly cardsStopped?: CardsStopped | null
}

/** One reservation as the night's list reads it. */
export interface ReservationRow {
  readonly id: string
  readonly kind: ReservationKind
  readonly status: ReservationStatus
  /** The hour the party is expected, or the hour a walk-in was written down. */
  readonly startsAt: Date
  /** The end hour staff set themselves; null leaves the end to the turn time. */
  readonly endsAt: Date | null
  readonly partySize: number | null
  /** What to call the party: the guest record's name, or the name written on the book. */
  readonly name: string | null
  /** The guest's number, for the call link; null where the booking carries none. */
  readonly phone: string | null
  readonly guestId: string | null
  readonly note: string | null
  readonly reason: string | null
  /** The spots the party holds, by name, in the plan's own order. */
  readonly spots: readonly string[]
  /** The Area an online request asked for, by name (#580): "Asked for: {area}"; null for none. */
  readonly askedFor: string | null
  readonly seatedAt: Date | null
  readonly endedAt: Date | null
  /** Past its hour and nobody present yet (`LATE_AFTER_MINUTES`); nothing is freed by it. */
  readonly late: boolean
  /**
   * Cancelled by the venue's own undo of a mis-tapped walk-in (`UNDONE_ARRIVAL_REASON`, #329), not
   * by a guest who called off: the list says which, so a hostess never reads one as the other.
   */
  readonly cancelledByVenue: boolean
  /** When the row last changed, so a sheet can tell that somebody else has moved on. */
  readonly updatedAt: Date
  /** Where its prepayment stands (#583): "Prepayment pending" and "No longer paid" read from it. */
  readonly prepayment: PrepaymentLife
  /** What needs a look about its prepayment (#1290), or null. */
  readonly paymentLook: PaymentLookKind | null
}

/** The counts the filters carry: every status with a row, plus the whole night and the late ones. */
export interface ReservationCounts {
  readonly all: number
  readonly late: number
  /** The bookings whose prepayment still wants the money: pending, or the hold lapsed (#583). */
  readonly prepayment: number
  readonly byStatus: Readonly<Record<ReservationStatus, number>>
}

/** One night of reservations, as the list draws it. */
export interface ReservationNightRead {
  /** The service day read (`YYYY-MM-DD`). */
  readonly day: string
  readonly today: string
  /** The night's service day has ended, so it is a night that has **passed** (D135). */
  readonly passed: boolean
  /** Somebody closed the night (D138): a record now, whatever the past-nights switch says. */
  readonly closed: boolean
  /** Null when the night may be written; the refusal code when it may not. */
  readonly writable: ReservationRefusal | null
  /** The venue has no reservation settings yet, so it has no turn time (D135). */
  readonly settingsMissing: boolean
  /** The night's parties in arrival order (the earliest hour first), blocks left out. */
  readonly rows: readonly ReservationRow[]
  /**
   * The parties with no spot, oldest first (#330): the same rows as the Waiting ones above, in the
   * queue's own order and with the three things a queue needs — its order, how long each has
   * waited, and the number to ring. The night's "Waiting" filter draws them; there is no second
   * list (D137).
   */
  readonly waiting: readonly WaitingPartyRead[]
  /** The night's lines taken out of the book, for whoever may bring one back (D135). */
  readonly deleted: readonly ReservationRow[]
  readonly counts: ReservationCounts
  /** More parties than were returned: a night of over `MAX_NIGHT_ROWS` lines. */
  readonly hasMore: boolean
  /** The nights around today that hold a reservation, for the day picker (the others are greyed). */
  readonly days: readonly string[]
}

/** One line of a reservation's history, from the one Log (D141). */
export interface ReservationHistoryLine {
  readonly seq: number
  readonly at: Date
  readonly kind: string
  readonly fromState: string | null
  readonly toState: string | null
  readonly reason: string | null
  readonly who: Who
  readonly via: string | null
  /**
   * The person reading wrote this line themselves (their own account or their own staff record):
   * the sheet never tells someone that they changed the reservation under their own eyes.
   */
  readonly mine: boolean
  /** Its prepayment's provider (its kind), on the lines about it; null on the rest. */
  readonly providerKind: string | null
  /** Why its prepayment ended, as the entry keeps it (#1290); absent where it keeps nothing. */
  readonly because?: PaymentBecause
}

/** One reservation and everything about it, for its sheet. */
export interface ReservationDetail {
  readonly row: ReservationRow
  readonly serviceDate: string
  /** Who wrote it down; null for a line nobody's hand made (a sweep, or the website in part 2). */
  readonly madeBy: Who | null
  /** The guest's email, where the venue's record holds one (D140). */
  readonly email: string | null
  /** The spots it holds, as ids in the same order as `row.spots`: what an edit form starts from. */
  readonly spotIds: readonly string[]
  /** The version an edit form is opened on (`version.ts`); a save over another one is refused. */
  readonly version: string
  /** The actor took this booking themselves, so may take it out without managing bookings. */
  readonly mine: boolean
  /** The pay rule this party carries, and the spots a table's own setting beats it on (#334). */
  readonly payRule: ReservationPayRuleRead
  /** Its own history, oldest first, from the Log: never a guest's contact details (D140). */
  readonly history: readonly ReservationHistoryLine[]
  /**
   * The night's end marked it (No-show, Not seated) and nobody has moved it since (#332): "Put
   * back" is offered, an admin's action. A hostess's own No-show is not this.
   */
  readonly endedByNightEnd: boolean
  /** The booking's prepayment (#582, D136); null where it asked for none. */
  readonly prepayment: ReservationPrepaymentRead | null
  /** The money on it (#584): the sheet's Money line; null where there is none. */
  readonly money: ReservationMoneyRead | null
  /** What the sheet may offer for the money while it is not in (#583). */
  readonly prepaymentOffers: ReservationPrepaymentOffers
  /**
   * What the provider said of its prepayment after that had ended, where `prepayment` can't say it
   * (#1290): an earlier card of the booking was charged too, beside what it was paid with since, or
   * one that ended not known was not charged. Null for neither.
   */
  readonly prepaymentLate: 'charged_too' | 'not_charged' | null
}

/**
 * The prepayment's buttons (#583), as the booking's own state allows them. The venue's payment
 * account and the platform's gate are the web's to add: core reaches no provider.
 */
export interface ReservationPrepaymentOffers {
  /** "Send payment link": a booking ahead whose card is not held, the venue asking a prepayment. */
  readonly link: boolean
  /** "Paid in cash": money asked for and not in. */
  readonly cash: boolean
  /** Confirm says the hold lapsed and offers the link again. */
  readonly confirmLink: boolean
  /**
   * "Record money…": never while the card holds it, and while the money is still wanted only on a
   * closed booking, where recording it ends the pending prepayment (#669).
   */
  readonly record: boolean
  /** What the link asks: the booking's own amount, else the venue's online amount; null for none. */
  readonly amountMinor: number | null
  /**
   * "Close as unresolved" (#661): the prepayment never settled and its capture deadline is 7 days
   * past, and the reader holds it (`booking_money.close`) on their own sign-in.
   */
  readonly closeUnresolved: boolean
}

/** How a booking's prepayment stands, for the sheet's Prepayment line (#582). */
export interface ReservationPrepaymentRead {
  /**
   * Asked (the card not held yet), held, being checked (the hold's deadline has passed and the
   * payment has not ended, D214), taken, let go, not taken (the capture failed), lapsed (the hold
   * ran out at its deadline, #583), paid in cash (#583), or closed by a person as unresolved (#661:
   * Restro never learnt how it ended; the payment account used then says), or ended because
   * Restro lost access to the payment account: never charged, or not known if charged (D213).
   */
  readonly state:
    | 'asked'
    | 'held'
    | 'checking'
    | 'taken'
    | 'released'
    | 'not_taken'
    | 'lapsed'
    | 'cash'
    | 'unresolved'
    | 'charged_late'
    | AccessLostEnding
  /** Its life as `prepaymentLife` reads it (#583). */
  readonly life: PrepaymentLife
  /** A payment of the guest's card stands behind it, so its amount can change before Confirm. */
  readonly withPayment: boolean
  /** What Confirm takes (or took), minor units of `currency`. */
  readonly amountMinor: number
  /** What the guest's card holds: the most the amount can be (a hold is never raised). */
  readonly heldMinor: number
  readonly currency: string
  /**
   * From when an owner may close it as unresolved (#661), while its payment has not settled; null
   * once settled or with no payment.
   */
  readonly closableAt: Date | null
}

/** What the sheet's Pay rule section reads (#334; D135, D122 §5). */
export interface ReservationPayRuleRead {
  /** The rule the party carries; null is the club's own rule, which is the absence of one. */
  readonly rule: PayRule | null
  /**
   * The party's spots whose **table** carries a pay-first setting of its own, which wins over the
   * party's rule. The sheet says so in one line instead of drawing the party's rule as if it were
   * in force, and says it whether or not a rule is set.
   */
  readonly beaten: readonly PayRuleBeaten[]
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

/**
 * The sheet's prepayment, from the reservation's `prepay_` columns and its payment: the payment says
 * what is held, and a capture the provider refused reads as not taken (`prepaymentNotTaken`),
 * or as being checked while its hold still stands past the payment's deadline (#1290).
 */
async function prepaymentOfRow(
  tx: ReadTx,
  venueId: string,
  row: {
    readonly prepayState: string
    readonly prepayMethod: string | null
    readonly prepayMinor: number | null
    readonly prepayCurrency: string | null
    readonly prepayPaymentId: string | null
  },
  lateCharge: LateChargeFact,
  now: Date,
): Promise<{
  readonly read: ReservationPrepaymentRead
  /** Its payment's own state; null where no payment is behind it. */
  readonly paymentState: string | null
} | null> {
  if (row.prepayMinor === null || row.prepayCurrency === null) return null
  // Paid in cash leaves the online prepayment at none and the money on the record (#583, #584).
  const cash = row.prepayMethod === 'cash'
  // Paid by a late charge: the first card's, though nothing is asked any more (#1290).
  const paidLate = lateCharge === 'standing' && row.prepayMethod === null
  if (row.prepayState === 'none' && !cash && !paidLate) return null
  const [payment] =
    row.prepayPaymentId === null
      ? []
      : await tx
          .select({
            state: payments.state,
            reason: payments.reason,
            amountMinor: payments.amountMinor,
            captureBefore: payments.captureBefore,
            sessionEndsAt: payments.sessionEndsAt,
            createdAt: payments.createdAt,
            settledAt: payments.settledAt,
          })
          .from(payments)
          .where(
            and(
              eq(payments.id, row.prepayPaymentId),
              eq(payments.venueId, venueId),
              eq(payments.kind, 'prepayment'),
            ),
          )
  const life = prepaymentLife({ ...row, payment: payment ?? null, lateCharge }, now)
  const lost = payment === undefined ? null : accessLostEnding(payment.state)
  // Past its deadline a refused capture's hold is still being let go: nothing is called over yet.
  const checked = payment?.state === 'cancelling' && life === 'checking'
  const state = cash
    ? 'cash'
    : life === 'charged_late'
      ? 'charged_late'
      : // Charged after it had ended and given back in full since, or asked for again after that.
        lateCharge === 'returned' && (life === 'released' || life === 'pending')
        ? life === 'pending'
          ? 'asked'
          : 'released'
        : lost !== null
          ? lost
          : payment !== undefined && prepaymentNotTaken(payment) && !checked
            ? 'not_taken'
            : payment !== undefined && prepaymentUnresolved(payment)
              ? 'unresolved'
              : life === 'lapsed' || life === 'checking'
                ? life
                : row.prepayState === 'held' ||
                    row.prepayState === 'taken' ||
                    row.prepayState === 'released'
                  ? row.prepayState
                  : 'asked'
  const read: ReservationPrepaymentRead = {
    state,
    life,
    withPayment: payment !== undefined,
    amountMinor: row.prepayMinor,
    heldMinor: payment?.amountMinor ?? row.prepayMinor,
    currency: row.prepayCurrency,
    closableAt:
      payment === undefined || payment.settledAt !== null
        ? null
        : prepaymentUnresolvedFrom(payment),
  }
  return { read, paymentState: payment?.state ?? null }
}

/**
 * The night asked for, or today. Unlike the Log's own `dayOf`, a night **ahead** is kept: a
 * reservation list has to reach the nights still to come, and D135 puts no limit on how far
 * (the screen opens on today all the same, every time it is entered).
 */
export function reservationDayOf(asked: string | undefined, today: string): string {
  return asked !== undefined && DAY.test(asked) ? asked : today
}

/** True when a party is past its hour and nobody has marked it present yet (D135). */
export function isLate(
  row: Pick<ReservationRow, 'status' | 'startsAt'>,
  now: Date,
  afterMinutes: number = LATE_AFTER_MINUTES,
): boolean {
  if (row.status !== 'reserved') return false
  return row.startsAt.getTime() + afterMinutes * 60_000 <= now.getTime()
}

/** Opens the night's screens: the actor must hold "working tonight's reservations" (D141). */
export async function openReservations(
  tx: ReadTx,
  input: ReadInput,
  /** Any one of these opens the read: the guests' own reads ask for `guests.see`. */
  needs: readonly VenueKey[] = ['bookings.see'],
): Promise<
  | {
      readonly ok: true
      readonly reader: Reader
      readonly editPastNights: boolean
      readonly phoneRequired: boolean
      /** The venue has a payment account: only then is `cardsStoppedNow` worth a read. */
      readonly takesCards: boolean
    }
  | { readonly ok: false; readonly code: ReservationReadRefusal }
> {
  const opened = await open(tx, input)
  if (!opened.ok) return opened
  if (!needs.some((key) => opened.reader.may(key))) {
    return { ok: false, code: 'permission_denied' }
  }
  const [settings] = await tx
    .select({
      editPastNights: reservationSettings.editPastNights,
      phoneRequired: reservationSettings.phoneRequired,
      takesCards: hasPaymentAccount(opened.reader.venue.id),
    })
    // From the venue: one whose reservation settings were never saved may still take cards.
    .from(venues)
    .leftJoin(reservationSettings, eq(reservationSettings.venueId, venues.id))
    .where(eq(venues.id, opened.reader.venue.id))
  return {
    ok: true,
    reader: opened.reader,
    editPastNights: settings?.editPastNights ?? false,
    phoneRequired: settings?.phoneRequired ?? true,
    takesCards: settings?.takesCards ?? false,
  }
}

/** Holding either opens the Reservations screen: the book and the plan, or the guest list. */
const OPENS_RESERVATIONS: readonly VenueKey[] = ['bookings.see', 'guests.see']

/** The flag of a view (#1290): one read, and none at a venue that takes no cards through Restro. */
export async function cardsStoppedNow(
  tx: ReadTx,
  opened: { readonly reader: Reader; readonly takesCards: boolean },
): Promise<CardsStopped | null> {
  if (!opened.takesCards) return null
  return (await readPayingNow(tx, opened.reader.venue.id))?.cardsStopped ?? null
}

/** Every permission of the reservations area, as the list has them. */
const RESERVATION_KEYS = PERMISSION_KEYS.filter(
  (key): key is VenueKey =>
    PERMISSION_LIST[key].area === 'reservations' || key === 'account.connect',
)

/** The actor's access, as both night reads and the plan read (#327) hand it to a screen. */
export const accessOf = (
  reader: Reader,
  editPastNights: boolean,
  phoneRequired = true,
): ReservationAccess => ({
  venue: reader.venue,
  keys: RESERVATION_KEYS.filter((key) => reader.may(key)),
  device: reader.device,
  today: reader.today,
  editPastNights,
  phoneRequired,
})

/** What the actor holds here, for the tab bar and the venue page. */
export async function readReservationAccess(
  pool: DbPool,
  input: ReadInput,
): Promise<
  | { readonly ok: true; readonly access: ReservationAccess }
  | { readonly ok: false; readonly code: ReservationReadRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await openReservations(tx, input, OPENS_RESERVATIONS)
    return opened.ok
      ? ({
          ok: true,
          access: accessOf(opened.reader, opened.editPastNights, opened.phoneRequired),
        } as const)
      : opened
  })
}

/**
 * The venues, of those asked, at which the actor works tonight's reservations: what
 * `readReservationAccess` says for each, read in one transaction under one tenant setting, for the
 * admin frame's sidebar and bottom bar (#467, one read instead of one per venue).
 */
export async function readReservationsOfferedAt(
  pool: DbPool,
  input: Omit<ReadInput, 'venueId'> & { readonly venueIds: readonly string[] },
): Promise<ReadonlySet<string>> {
  const { venueIds, ...rest } = input
  if (venueIds.length === 0) return new Set()
  return withTenant(pool, input.tenantId, async (tx) => {
    const offered = new Set<string>()
    // One transaction carries one statement at a time, so the venues are asked in turn.
    for (const venueId of venueIds) {
      if ((await openReservations(tx, { ...rest, venueId }, OPENS_RESERVATIONS)).ok)
        offered.add(venueId)
    }
    return offered
  })
}

/** An empty count of every status, so a filter's number is never undefined. */
function emptyByStatus(): Record<ReservationStatus, number> {
  return Object.fromEntries(RESERVATION_STATUSES.map((status) => [status, 0])) as Record<
    ReservationStatus,
    number
  >
}

/** The spots each of these reservations holds, by name, in the plan's own order. */
async function spotsOf(
  tx: ReadTx,
  reservationIds: readonly string[],
): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>()
  if (reservationIds.length === 0) return held
  const rows = await tx
    .select({ reservationId: reservationSpots.reservationId, name: spots.name })
    .from(reservationSpots)
    .innerJoin(spots, eq(spots.id, reservationSpots.spotId))
    .where(
      and(
        inArray(reservationSpots.reservationId, [...reservationIds]),
        isNull(reservationSpots.releasedAt),
      ),
    )
  for (const row of rows) {
    const names = held.get(row.reservationId)
    if (names === undefined) held.set(row.reservationId, [row.name])
    else names.push(row.name)
  }
  // Natural order (1, 2, 10), in code: SQL's text order puts 10 before 2 (S5).
  for (const names of held.values()) names.sort(compareSpotNames)
  return held
}

/** The columns the night's list reads of every reservation. */
const nightColumns = {
  id: reservations.id,
  kind: reservations.kind,
  status: reservations.status,
  startsAt: reservations.startsAt,
  endsAt: reservations.endsAt,
  partySize: reservations.partySize,
  partyLabel: reservations.partyLabel,
  guestId: reservations.guestId,
  guestName: guests.name,
  guestPhone: guests.phone,
  note: reservations.note,
  reason: reservations.reason,
  askedFor: areas.name,
  seatedAt: reservations.seatedAt,
  endedAt: reservations.endedAt,
  updatedAt: reservations.updatedAt,
  prepayState: reservations.prepayState,
  prepayMethod: reservations.prepayMethod,
  paymentId: payments.id,
  paymentState: payments.state,
  paymentReason: payments.reason,
  paymentCaptureBefore: payments.captureBefore,
} as const

/** The Area an online request asked for (#580), joined by name for the list and the sheet. */
const askedArea = and(
  eq(areas.tenantId, reservations.tenantId),
  eq(areas.id, reservations.requestedAreaId),
)

/** The booking's own prepayment (#583), joined for the list's word and the Pending count. */
const ownPrepayment = and(
  eq(payments.tenantId, reservations.tenantId),
  eq(payments.id, reservations.prepayPaymentId),
  eq(payments.kind, 'prepayment'),
)

/** Those of these prepayments that ended not known, and the provider has said since if charged. */
async function answeredLateOf(
  tx: ReadTx,
  venueId: string,
  prepayments: readonly { readonly id: string | null; readonly state: string | null }[],
): Promise<ReadonlySet<string>> {
  const unknown = prepayments.flatMap(({ id, state }) =>
    id !== null && state === 'outcome_unknown' ? [{ id, state, shared: false }] : [],
  )
  const money = await endedMoneyOf(tx, venueId, unknown)
  return new Set(unknown.filter(({ id }) => money.get(id) !== 'unknown').map(({ id }) => id))
}

/** The late charges of those of these bookings a prepayment was ever made for, in one read. */
async function lateChargesOfListed(
  tx: ReadTx,
  venueId: string,
  rows: readonly { readonly id: string; readonly paymentId: string | null }[],
): Promise<ReadonlyMap<string, BookingLateCharge>> {
  const paid = rows.filter(({ paymentId }) => paymentId !== null)
  return bookingLateCharges(
    tx,
    venueId,
    paid.map(({ id }) => id),
  )
}

/** Where a listed row's prepayment stands, from the columns `nightColumns` joins (#583). */
function lifeOfListed(
  row: {
    readonly prepayState: string
    readonly prepayMethod: string | null
    readonly paymentState: string | null
    readonly paymentReason: string | null
    readonly paymentCaptureBefore: Date | null
  },
  lateCharge: LateChargeFact,
  now: Date,
): PrepaymentLife {
  return prepaymentLife(
    {
      prepayState: row.prepayState,
      prepayMethod: row.prepayMethod,
      payment:
        row.paymentState === null
          ? null
          : {
              state: row.paymentState,
              reason: row.paymentReason,
              captureBefore: row.paymentCaptureBefore,
            },
      lateCharge,
    },
    now,
  )
}

/** One night of a venue, with the nights around it that hold something. */
export async function readReservationNight(
  pool: DbPool,
  input: ReadInput & { readonly day?: string },
): Promise<
  | {
      readonly ok: true
      readonly access: ReservationAccess
      readonly night: ReservationNightRead
    }
  | { readonly ok: false; readonly code: ReservationReadRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await openReservations(tx, input)
    if (!opened.ok) return opened
    const { reader, editPastNights, phoneRequired } = opened
    const now = input.now ?? new Date()
    const day = reservationDayOf(input.day, reader.today)
    const nightOf = and(
      eq(reservations.venueId, reader.venue.id),
      eq(reservations.serviceDate, day),
      isNull(reservations.deletedAt),
      // A block is nobody coming: the plan screen owns it (#327), the arrival list does not.
      sql`${reservations.kind} <> 'block'`,
    )
    const found = await tx
      .select(nightColumns)
      .from(reservations)
      .leftJoin(guests, eq(guests.id, reservations.guestId))
      .leftJoin(areas, askedArea)
      .leftJoin(payments, ownPrepayment)
      .where(nightOf)
      // Arrival order, not the order the bookings were taken in (D135, the lead's call).
      .orderBy(asc(reservations.startsAt), asc(reservations.id))
      .limit(MAX_NIGHT_ROWS + 1)
    const page = found.slice(0, MAX_NIGHT_ROWS)
    const held = await spotsOf(
      tx,
      page.map((row) => row.id),
    )
    const toRow = (
      row: (typeof page)[number],
      spotsHeld: Map<string, string[]> = held,
    ): ReservationRow => {
      const status = row.status as ReservationStatus
      const party = {
        id: row.id,
        kind: row.kind as ReservationKind,
        status,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        partySize: row.partySize,
        name: row.partyLabel ?? row.guestName,
        phone: row.guestPhone,
        guestId: row.guestId,
        note: row.note,
        reason: row.reason,
        spots: spotsHeld.get(row.id) ?? [],
        askedFor: row.askedFor,
        seatedAt: row.seatedAt,
        endedAt: row.endedAt,
        cancelledByVenue: status === 'cancelled' && row.reason === UNDONE_ARRIVAL_REASON,
        updatedAt: row.updatedAt,
        prepayment: lifeOfListed(row, lateChargeFact(lateCharges.get(row.id), row.paymentId), now),
      }
      const look = paymentLook({
        kind: 'prepayment',
        life: party.prepayment,
        state: row.paymentState,
        answeredLate: row.paymentId !== null && answeredLate.has(row.paymentId),
      })
      return { ...party, paymentLook: look, late: isLate(party, now) }
    }

    // The bin (D135: Delete is a real button, and a manager brings a line back): the night's lines
    // that were taken out of the book, for whoever can bring one back. A shared device is offered
    // them too — the PIN names the person, and the write decides.
    const binned =
      reader.may('bookings.delete_any') || reader.device
        ? await tx
            .select(nightColumns)
            .from(reservations)
            .leftJoin(guests, eq(guests.id, reservations.guestId))
            .leftJoin(areas, askedArea)
            .leftJoin(payments, ownPrepayment)
            .where(
              and(
                eq(reservations.venueId, reader.venue.id),
                eq(reservations.serviceDate, day),
                isNotNull(reservations.deletedAt),
                sql`${reservations.kind} <> 'block'`,
              ),
            )
            .orderBy(asc(reservations.startsAt), asc(reservations.id))
            .limit(MAX_BIN_ROWS)
        : []
    const binnedSpots = await spotsOf(
      tx,
      binned.map((row) => row.id),
    )
    const answeredLate = await answeredLateOf(
      tx,
      reader.venue.id,
      [...page, ...binned].map((row) => ({ id: row.paymentId, state: row.paymentState })),
    )
    const lateCharges = await lateChargesOfListed(tx, reader.venue.id, [...page, ...binned])
    const rows: ReservationRow[] = page.map((row) => toRow(row))

    const byStatus = emptyByStatus()
    let late = 0
    let prepayment = 0
    for (const row of rows) {
      byStatus[row.status] += 1
      if (row.late) late += 1
      if (prepaymentWanted(row.prepayment)) prepayment += 1
    }

    const [night] = await tx
      .select({ closedAt: reservationNights.closedAt })
      .from(reservationNights)
      .where(
        and(eq(reservationNights.venueId, reader.venue.id), eq(reservationNights.serviceDate, day)),
      )
    const [settings] = await tx
      .select({ editPastNights: reservationSettings.editPastNights })
      .from(reservationSettings)
      .where(eq(reservationSettings.venueId, reader.venue.id))
    const writable =
      settings === undefined
        ? 'settings_missing'
        : nightWritable({ serviceDate: reader.today, may: reader.may }, day, settings)

    const days = await tx
      .selectDistinct({ day: reservations.serviceDate })
      .from(reservations)
      .where(and(eq(reservations.venueId, reader.venue.id), isNull(reservations.deletedAt)))
      .orderBy(desc(reservations.serviceDate))
      .limit(LISTED_NIGHTS * 2)

    return {
      ok: true,
      access: {
        ...accessOf(reader, editPastNights, phoneRequired),
        cardsStopped: await cardsStoppedNow(tx, opened),
      },
      night: {
        day,
        today: reader.today,
        passed: day < reader.today,
        closed: night?.closedAt != null,
        writable,
        settingsMissing: settings === undefined,
        rows,
        waiting: await waitingParties(tx, reader.venue.id, day, now),
        deleted: binned.map((row) => toRow(row, binnedSpots)),
        counts: { all: rows.length, late, prepayment, byStatus },
        hasMore: found.length > page.length,
        days: days.map((row) => row.day),
      },
    } as const
  })
}

/**
 * The staff member the reader is: a PIN on a shared device names one, a signed-in person is matched
 * to their own staff record. Null for the device's own account and for Restro's team — their PIN or
 * their permissions decide, not a booking being theirs (`staffMemberOf` is the write side's).
 */
async function staffMemberFor(tx: ReadTx, input: ReadInput): Promise<string | null> {
  if (input.actor.kind === 'staff') return input.actor.staffMemberId
  if (input.actor.kind !== 'user') return null
  const [member] = await tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(
      and(
        eq(staffMembers.tenantId, input.tenantId),
        eq(staffMembers.userId, input.actor.userId),
        isNull(staffMembers.archivedAt),
      ),
    )
  return member?.id ?? null
}

/** The Log kinds a reservation's own history is made of (#323). */
const HISTORY_KINDS = [
  'reservation.created',
  'reservation.changed',
  'reservation.status',
  'reservation.spots',
  'reservation.restored',
  'reservation.pay_rule',
  'reservation.money',
  'reservation.prepayment',
  NOT_ENDED_KIND,
  TEAM_TOLD_KIND,
] as const

/**
 * One reservation for its sheet, with its history from the one Log (D141). `detail` is null when
 * the venue has no such line, or it was taken out of the book: the sheet says so rather than
 * loading for ever.
 */
export async function readReservationDetail(
  pool: DbPool,
  input: ReadInput & {
    readonly reservationId: string
    /**
     * The person a shared device remembers (D141 12.11), where the reader is that device's account:
     * the device reads as itself but writes as them, so the lines they wrote are the reader's own.
     */
    readonly deviceStaffMemberId?: string | null
  },
): Promise<
  | {
      readonly ok: true
      readonly access: ReservationAccess
      readonly detail: ReservationDetail | null
    }
  | { readonly ok: false; readonly code: ReservationReadRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await openReservations(tx, input)
    if (!opened.ok) return opened
    const { reader, editPastNights, phoneRequired } = opened
    const access = accessOf(reader, editPastNights, phoneRequired)
    const now = input.now ?? new Date()
    const [row] = await tx
      .select({
        id: reservations.id,
        serviceDate: reservations.serviceDate,
        kind: reservations.kind,
        status: reservations.status,
        startsAt: reservations.startsAt,
        endsAt: reservations.endsAt,
        partySize: reservations.partySize,
        partyLabel: reservations.partyLabel,
        guestId: reservations.guestId,
        guestName: guests.name,
        guestPhone: guests.phone,
        guestEmail: guests.email,
        note: reservations.note,
        reason: reservations.reason,
        madeBy: reservations.madeBy,
        seatedAt: reservations.seatedAt,
        endedAt: reservations.endedAt,
        updatedAt: reservations.updatedAt,
        payRule: reservations.payRule,
        askedFor: areas.name,
        prepayState: reservations.prepayState,
        prepayMethod: reservations.prepayMethod,
        prepayMinor: reservations.prepayMinor,
        prepayCurrency: reservations.prepayCurrency,
        prepayPaymentId: reservations.prepayPaymentId,
        prepayReturn: reservations.prepayReturn,
      })
      .from(reservations)
      .leftJoin(guests, eq(guests.id, reservations.guestId))
      .leftJoin(areas, askedArea)
      .where(
        and(
          eq(reservations.id, input.reservationId),
          eq(reservations.venueId, reader.venue.id),
          isNull(reservations.deletedAt),
        ),
      )
    if (row === undefined) return { ok: true, access, detail: null } as const
    const held = await spotsOf(tx, [row.id])
    const heldRows = await tx
      .select({
        spotId: reservationSpots.spotId,
        updatedAt: reservationSpots.updatedAt,
        released: reservationSpots.releasedAt,
      })
      .from(reservationSpots)
      .innerJoin(spots, eq(spots.id, reservationSpots.spotId))
      .where(eq(reservationSpots.reservationId, row.id))
      .orderBy(asc(spots.name))
    const status = row.status as ReservationStatus
    const party = {
      id: row.id,
      kind: row.kind as ReservationKind,
      status,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      partySize: row.partySize,
      name: row.partyLabel ?? row.guestName,
      phone: row.guestPhone,
      guestId: row.guestId,
      note: row.note,
      reason: row.reason,
      spots: held.get(row.id) ?? [],
      askedFor: row.askedFor,
      seatedAt: row.seatedAt,
      endedAt: row.endedAt,
      cancelledByVenue: status === 'cancelled' && row.reason === UNDONE_ARRIVAL_REASON,
      updatedAt: row.updatedAt,
    }

    const entries = await tx
      .select({
        seq: logEntries.seq,
        at: logEntries.at,
        kind: logEntries.kind,
        fromState: logEntries.fromState,
        toState: logEntries.toState,
        reason: logEntries.reason,
        actor: logEntries.actor,
        via: logEntries.via,
        reservationId: logEntries.reservationId,
        details: logEntries.details,
        providerKind: payments.providerKind,
      })
      .from(logEntries)
      .leftJoin(payments, eq(payments.id, logEntries.paymentId))
      .where(
        and(
          eq(logEntries.venueId, reader.venue.id),
          eq(logEntries.reservationId, row.id),
          inArray(logEntries.kind, [...HISTORY_KINDS]),
        ),
      )
      .orderBy(asc(logEntries.seq))
    const becauses = await becauseOf(tx, reader.venue.id, entries)
    const named = await whoOf(tx, [
      ...entries.map((entry) => entry.actor),
      ...(row.madeBy === null ? [] : [`staff:${row.madeBy}`]),
    ])
    // Where a table's own pay-first setting beats the party's rule (#334). The venue's settings are
    // read here and nowhere else in this module: the resolution itself is `payFirstRuleAt`'s.
    const [venue] = await tx
      .select({ settings: venues.settings })
      .from(venues)
      .where(eq(venues.id, reader.venue.id))
    // Who the reader is in the Log's own words, so their own lines are known as theirs: the
    // account, its staff member, and on a shared device the person it remembers.
    const me = await staffMemberFor(tx, input)
    const device = input.deviceStaffMemberId ?? null
    const myActors = new Set<string>([
      ...(input.actor.kind === 'user' || input.actor.kind === 'operator'
        ? [actorText(input.actor)]
        : []),
      ...(me === null ? [] : [`staff:${me}`]),
      ...(device === null ? [] : [`staff:${device}`]),
    ])
    const beaten = await payRuleBeatenAt(tx, {
      reservationId: row.id,
      settings: readPayFirstSettings(venue?.settings ?? {}),
    })
    const late = (
      await lateChargesOfListed(tx, reader.venue.id, [
        { id: row.id, paymentId: row.prepayPaymentId },
      ])
    ).get(row.id)
    const stands = await prepaymentOfRow(
      tx,
      reader.venue.id,
      row,
      lateChargeFact(late, row.prepayPaymentId),
      now,
    )
    const prepayment = stands?.read ?? null
    const life: PrepaymentLife = prepayment?.life ?? 'none'
    const answeredLate = await answeredLateOf(tx, reader.venue.id, [
      { id: row.prepayPaymentId, state: stands?.paymentState ?? null },
    ])
    // The link asks the booking's own amount, else the venue's online one; none where the venue
    // asks no prepayment (the command refuses `prepayment_off` the same way).
    const [asked] = await tx
      .select({ online: reservationSettings.online })
      .from(reservationSettings)
      .where(eq(reservationSettings.venueId, reader.venue.id))
    const asking = readOnlineSettings(asked?.online)
    const linkAmount =
      asking.prepayment && asking.prepaymentMinor !== null
        ? (row.prepayMinor ?? asking.prepaymentMinor)
        : null

    return {
      ok: true,
      access,
      detail: {
        row: {
          ...party,
          prepayment: life,
          paymentLook: paymentLook({
            kind: 'prepayment',
            life,
            state: stands?.paymentState ?? null,
            answeredLate: answeredLate.size > 0,
          }),
          late: isLate(party, now),
        },
        serviceDate: row.serviceDate,
        madeBy: row.madeBy === null ? null : (named.get(`staff:${row.madeBy}`) ?? null),
        email: row.guestEmail,
        spotIds: heldRows.filter((one) => one.released === null).map((one) => one.spotId),
        version: reservationVersion(
          row.updatedAt,
          heldRows.reduce<Date | null>(
            (newest, one) => (newest === null || one.updatedAt > newest ? one.updatedAt : newest),
            null,
          ),
        ),
        mine: row.madeBy !== null && row.madeBy === me,
        payRule: { rule: storedPayRule(row.payRule), beaten },
        prepayment,
        prepaymentLate:
          late?.twice === true
            ? 'charged_too'
            : life === 'unknown' && answeredLate.size > 0
              ? 'not_charged'
              : null,
        money: await readMoney(tx, row),
        prepaymentOffers: {
          link: linkAmount !== null && paymentLinkOffered(life, status),
          cash: paidInCashOffered(life, status),
          confirmLink: linkAmount !== null && confirmOffersLink(life),
          record: recordMoneyOffered(life, status),
          amountMinor: linkAmount,
          // An owner's, on their own sign-in: never a PIN on a shared device (settings-class).
          closeUnresolved:
            prepayment?.closableAt != null &&
            now.getTime() >= prepayment.closableAt.getTime() &&
            reader.may('booking_money.close') &&
            !reader.device,
        },
        endedByNightEnd: endedByNightEnd(
          entries
            .filter((entry) => entry.kind === 'reservation.status')
            .map((entry) => ({
              fromState: entry.fromState as ReservationStatus | null,
              toState: entry.toState as ReservationStatus,
              reason: entry.reason,
            })),
          status,
        ),
        history: entries.map((entry): ReservationHistoryLine => {
          const because = becauses.get(entry.seq)
          return {
            seq: entry.seq,
            at: entry.at,
            kind: entry.kind,
            fromState: entry.fromState,
            toState: entry.toState,
            reason: entry.reason,
            who: named.get(entry.actor) ?? { kind: 'restro' },
            via: entry.via,
            mine: myActors.has(entry.actor),
            providerKind: entry.providerKind,
            ...(because === undefined ? {} : { because }),
          }
        }),
      },
    } as const
  })
}
