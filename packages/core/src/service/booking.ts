// The booking page's server side (#577; spec #322 Implementation Decisions 1, stories 1–9, 32, 33):
//
// - `readBookingFile` — what the worker publishes as `b/<venue id>.json`: the venue's name, whether
//   its page takes requests, its clock, each weekday's opening and closing, and its closed dates
//   from today on, and the club's own websites that may frame it (#609). Public fields only; the
//   publisher walks it for forbidden values (rule 3).
// - `readBookingNight` — the one narrow answer the page asks the server for: can this night be
//   booked, and if not, why (past, outside the hours, too far, a closed date, the page off). Nothing
//   else: no count, no spot, no reservation (story 32).
// - `requestBooking` — a guest's request, behind Turnstile (D127 §5.1, story 33), written as the
//   guest command `reservation.request` through `applyService` (rule 1). A failed check is refused
//   before the database is asked; a siteverify that is down lets the request through and is
//   counted, as at Send and Pay.
// - `readGuestBooking` — what the guest's own link opens (#579): that one booking's night, hour,
//   party, spots and state, and whether it can still be called off. No phone, no note, no id.
// - `cancelGuestBooking` — the link's Cancel, behind Turnstile, written as the guest command
//   `reservation.guest_cancel` with the token's hash.
// - `readBookingPrepayment` — how the request's prepayment stands (#582), by the page's own handle:
//   the card form's values while the guest is at it, and nothing else about the payment.
//
// Read-only reads run on `withTenant`; the guest's write is the service write path's.

import { randomBytes, randomUUID } from 'node:crypto'

import {
  areas,
  type DbPool,
  type PAYMENT_STATES,
  payments,
  reservationSettings,
  reservationSpots,
  reservations,
  spots,
  venues,
  venueTables,
  withTenant,
} from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

import { type BookingNightVerdict, bookingNightHours, bookingNightVerdict } from '../booking-nights'
import { type GuestBookingState, guestBookingStateOf } from '../guest-booking'
import {
  BOOKING_FILE_AREAS_MAX,
  BOOKING_FILE_CLOSED_DATES_MAX,
  BOOKING_FILE_PLANS_MAX,
  BOOKING_FILE_SPOTS_MAX,
  type BookingFile,
} from '../guest-files'
import type { VenueId } from '../ids'
import { readLegalDetails } from '../legal-details'
import { serviceDate, wallClock } from '../service-day'
import { applyService } from './apply-service'
import {
  guestLinkExpired,
  guestLinkHashesEqual,
  guestLinkTokenFits,
  guestLinkTokenHash,
} from './booking-link'
import { isFinalPaymentState } from './capture-state'
import type { ServiceOptions } from './engine'
import { type HumanCheck, hashPaymentHandle, type QueuePayment } from './guest'
import { type GuestPrepaymentStop, prepaymentStop, type StoppablePrepayment } from './guest-stopped'
import { type BookingLateCharge, bookingLateCharges, lateChargeFact } from './late-charge'
import { type RefundedRow, refundMadeInFull, refundsHeldSql } from './refund-result'
import {
  type BookingSpotState,
  bookingPlanOf,
  bookingSpotStates,
} from './reservations/booking-plan'
import { guestCanCancel } from './reservations/guest-link'
import { bookingCalendarOf, bookingPageOn } from './reservations/online'
import { readOnlineSettings } from './reservations/online-settings'
import { prepaymentAccountOf, prepaymentNotTaken } from './reservations/prepayment'
import {
  accessLostEnding,
  type PrepaymentFacts,
  paymentLinkOffered,
  prepaymentLife,
} from './reservations/prepayment-life'
import { venueEmailsPrepaymentReceipt } from './reservations/prepayment-receipt'
import { refused, type ServiceResult } from './results'

/**
 * The venue and its reservation settings, as the reads need them; null for no live venue. The
 * plans and Areas are read only where `withOffer` (the night's verdict needs none of them, so the
 * night endpoint reads them once, for the spots).
 */
async function bookingVenue(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  { withOffer = true }: { readonly withOffer?: boolean } = {},
) {
  return withTenant(pool, tenantId, async (tx) => {
    const [venue] = await tx
      .select({
        id: venues.id,
        name: venues.name,
        timezone: venues.timezone,
        serviceDayEndsAt: venues.serviceDayEndsAt,
        settings: venues.settings,
        currency: venues.currency,
      })
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt)))
    if (venue === undefined) return null
    const [settings] = await tx
      .select({
        online: reservationSettings.online,
        closedDates: reservationSettings.closedDates,
        turnMinutes: reservationSettings.turnMinutes,
      })
      .from(reservationSettings)
      .where(eq(reservationSettings.venueId, venueId))
    // What the page offers beyond the night (#580), read only when the page is on and offers it.
    const guestMay = bookingPageOn(settings ?? null)
      ? readOnlineSettings(settings?.online).guestMay
      : 'night'
    const offer =
      guestMay === 'night' || !withOffer
        ? { areas: [], plans: [] }
        : await bookingPlanOf(tx, venueId)
    // Whether the venue's account can take a prepayment now (#582): read only for the file.
    const account = withOffer ? await prepaymentAccountOf(tx, venueId) : null
    // Whether its POS can email the prepayment's receipt (#585): read only for the file.
    const receiptEmail = account !== null && (await venueEmailsPrepaymentReceipt(tx, venueId))
    return { venue, settings: settings ?? null, guestMay, offer, account, receiptEmail }
  })
}

/**
 * The content of `b/<venue id>.json` at `now`, or null when the tenant has no such live venue.
 * `prepaymentsAllowed` is the platform's gate (`prepaymentsAllowed`, read by the caller from its
 * environment, #582): closed, the file asks for no prepayment, whatever the venue's setting says.
 */
export async function readBookingFile(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  now: Date,
  options: { readonly prepaymentsAllowed?: boolean } = {},
): Promise<BookingFile | null> {
  const found = await bookingVenue(pool, tenantId, venueId)
  if (found === null) return null
  const calendar = bookingCalendarOf(found.venue, found.settings?.closedDates ?? [])
  const today = serviceDate(now, calendar.timeZone, calendar.dayEndsAt)
  return {
    venue_id: found.venue.id as VenueId,
    name: found.venue.name,
    on: bookingPageOn(found.settings),
    time_zone: calendar.timeZone,
    day_ends_at: calendar.dayEndsAt,
    hours: calendar.hours,
    closed_dates: calendar.closedDates
      .filter((day) => day >= today)
      .slice(0, BOOKING_FILE_CLOSED_DATES_MAX),
    guest_may: found.guestMay,
    // The Areas name the spots' own Areas too, so both choices carry them; the plans only "pick
    // their own spot" draws. Nothing else of a plan: no Table, no kind's label (rule 3).
    areas: found.offer.areas.slice(0, BOOKING_FILE_AREAS_MAX).map((area) => ({
      id: area.id as BookingFile['areas'][number]['id'],
      name: area.name,
    })),
    plans:
      found.guestMay !== 'spot'
        ? []
        : found.offer.plans.slice(0, BOOKING_FILE_PLANS_MAX).map((plan) => ({
            id: plan.id as BookingFile['plans'][number]['id'],
            name: plan.name,
            spots: plan.spots.slice(0, BOOKING_FILE_SPOTS_MAX).map((spot) => ({
              id: spot.id as BookingFile['plans'][number]['spots'][number]['id'],
              name: spot.name,
              symbol: spot.symbol,
              seats: spot.seats,
              area: spot.area as BookingFile['plans'][number]['spots'][number]['area'],
              ...spot.place,
            })),
          })),
    prepayment: prepaymentOfFile(found, options.prepaymentsAllowed === true),
    // The club's own websites (#609), which the page's framing rule reads; left out when none.
    ...websitesOfFile(found.settings?.online),
    // The venue's own privacy notice (#1136), whatever its modules; left out when it gave none.
    ...privacyOfFile(found.venue.settings),
  }
}

/** The file's privacy notice (#1136): the address of the venue's legal details, once all four are in. */
function privacyOfFile(
  settings: Readonly<Record<string, unknown>>,
): Pick<BookingFile, 'privacy_url'> {
  const legal = readLegalDetails(settings)
  return legal === null ? {} : { privacy_url: legal.privacyUrl }
}

/** The file's websites (#609): the venue's own, where it names any. */
function websitesOfFile(online: unknown): Pick<BookingFile, 'websites'> {
  const websites = readOnlineSettings(online).websites
  return websites.length === 0 ? {} : { websites: [...websites] }
}

/** The file's prepayment (#582): the venue's amount and wording, where a booking asks for one. */
function prepaymentOfFile(
  found: NonNullable<Awaited<ReturnType<typeof bookingVenue>>>,
  allowed: boolean,
): BookingFile['prepayment'] {
  if (!allowed || found.account === null || !bookingPageOn(found.settings)) return null
  const online = readOnlineSettings(found.settings?.online)
  if (!online.prepayment || online.prepaymentMinor === null) return null
  return {
    amount_minor: online.prepaymentMinor,
    currency: found.venue.currency,
    wording: { ...online.prepaymentWording },
    refund_wording: { ...online.refundWording },
    receipt_email: found.receiptEmail,
  }
}

/**
 * The backend values of a venue the booking file must never hold (rule 3; #580): the tenant id,
 * every Table's id, code and code hash, and every Area's POS key. The Table is only how a spot
 * reaches its Area; the file names the Area and never the Table. A POS key the file also shows as
 * one of its own names (an Area keyed "1" beside a spot named "1") is dropped: it says nothing.
 */
export async function bookingBackendValues(
  pool: DbPool,
  file: BookingFile,
  scope: { readonly tenantId: string; readonly venueId: string },
): Promise<Set<string>> {
  const backend = new Set<string>([scope.tenantId])
  const tables = await withTenant(pool, scope.tenantId, (tx) =>
    tx
      .select({
        id: venueTables.id,
        qrToken: venueTables.qrToken,
        qrCodeHash: venueTables.qrCodeHash,
      })
      .from(venueTables)
      .where(eq(venueTables.venueId, scope.venueId)),
  )
  for (const table of tables) {
    backend.add(table.id)
    if (table.qrToken !== null) backend.add(table.qrToken)
    if (table.qrCodeHash !== null) backend.add(table.qrCodeHash)
  }
  const keys = await withTenant(pool, scope.tenantId, (tx) =>
    tx.select({ sourceKey: areas.sourceKey }).from(areas).where(eq(areas.venueId, scope.venueId)),
  )
  const shown = new Set<string>([
    file.name,
    ...file.areas.map((area) => area.name),
    ...file.plans.flatMap((plan) => [plan.name, ...plan.spots.map((spot) => spot.name)]),
  ])
  for (const key of keys) {
    if (key.sourceKey !== null && !shown.has(key.sourceKey)) backend.add(key.sourceKey)
  }
  return backend
}

/** Whether a night can be booked: `open`, or why not (`booking_off` when the page is off). */
export type BookingNightAnswer = BookingNightVerdict | 'booking_off'

/**
 * Whether `night` can be booked on the venue's page at `now`, or null when the tenant has no such
 * live venue. The page's own reading of its published file says the same up to 30 seconds earlier;
 * this is the answer the write itself will give.
 */
export async function readBookingNight(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  night: string,
  now: Date,
): Promise<BookingNightAnswer | null> {
  const found = await bookingVenue(pool, tenantId, venueId, { withOffer: false })
  if (found === null) return null
  if (!bookingPageOn(found.settings)) return 'booking_off'
  const calendar = bookingCalendarOf(found.venue, found.settings?.closedDates ?? [])
  return bookingNightVerdict(night, now, calendar)
}

/**
 * Free or taken, per spot of the venue's plans, on `night` (#580; story 32): only where the page is
 * on, offers "pick their own spot" and the night can be booked; null otherwise. Nothing else: no
 * names, no hours, no party. A blocked spot, or one another request waits on, reads taken; the
 * write still has the last word (`spot_taken`).
 */
export async function readBookingSpots(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  night: string,
  now: Date,
): Promise<Record<string, BookingSpotState> | null> {
  const found = await bookingVenue(pool, tenantId, venueId)
  if (found === null || found.settings === null || found.guestMay !== 'spot') return null
  const calendar = bookingCalendarOf(found.venue, found.settings.closedDates)
  if (bookingNightVerdict(night, now, calendar) !== 'open') return null
  const hours = bookingNightHours(night, calendar)
  if (hours === null) return null
  const spotIds = found.offer.plans.flatMap((plan) => plan.spots.map((spot) => spot.id))
  const turnMinutes = found.settings.turnMinutes
  return withTenant(pool, tenantId, (tx) =>
    bookingSpotStates(
      tx,
      found.venue,
      { serviceDate: night, opensAt: hours.opensAt, turnMinutes },
      spotIds,
    ),
  )
}

/** What a guest's request carries, as the booking API parsed it. */
export interface BookingRequestInput {
  readonly tenantId: string
  readonly venueId: string
  readonly actionId: string
  readonly serviceDate: string
  readonly partySize: number
  readonly guestName: string
  readonly phone: string
  readonly email: string
  readonly note: string | null
  /** The Area asked for, where the venue offers Areas (#580). */
  readonly areaId?: string | null
  /** The spots the guest picked himself, where the venue offers spots (#580). */
  readonly spotIds?: readonly string[]
  /** The guest ticked "Email me the receipt" for his prepayment (#585). */
  readonly receiptByEmail?: boolean
  /**
   * The prepayment the page showed, in minor units, 0 where it showed none: compared with what the
   * booking would be asked and never charged (D222 point 6). Undefined from a page that sent none,
   * which is refused.
   */
  readonly seenPrepaymentMinor: number | undefined
  /** Turnstile's token; without it the request is refused `human_check`. */
  readonly humanToken?: string
  /** Turnstile's siteverify; without it every request fails the check (fail closed). */
  readonly humanCheck?: HumanCheck
  /** Counts a check that failed, or that let a request through while siteverify was down. */
  readonly onGuard?: (kind: 'human_check_failed' | 'human_check_open') => void
  readonly now?: Date
  readonly jobId?: string
  /** The guest-link key (`GUEST_LINK_KEY`, #579); without it the request is taken with no link. */
  readonly guestLinkKey?: string
  /**
   * Queues what the request owes in its own transaction (#592): the "We got your request" email
   * (#579, in the answer's details), or the confirmed email of a booking that confirmed itself
   * (#580, owed through `stx.oweGuestEmail`).
   */
  readonly queueJobs?: ServiceOptions['queueJobs']
  /**
   * Whether the platform lets prepayments run here (`prepaymentsAllowed`, read by the caller from
   * its environment, #582). Off: no prepayment is asked, whatever the venue's setting says.
   */
  readonly prepaymentsAllowed?: boolean
}

/**
 * The request's answer, and the payment handle of the prepayment it asked (#582): the page's own
 * secret for its card form, given once and never stored (only its hash is, D127 2.2).
 */
export type BookingRequestResult = ServiceResult & { readonly prepaymentHandle?: string }

/**
 * A guest's request for a night: Turnstile first (the pay step's check too, #582: the request is
 * what asks for the prepayment), then `reservation.request` as a guest command with no table. The
 * answer is the command's: accepted with the reservation's id, or a named code.
 */
export async function requestBooking(
  pool: DbPool,
  input: BookingRequestInput,
): Promise<BookingRequestResult> {
  const token = input.humanToken
  const verdict =
    token === undefined || input.humanCheck === undefined
      ? 'failed'
      : await input.humanCheck(token, input.actionId, 'booking')
  if (verdict === 'failed') {
    input.onGuard?.('human_check_failed')
    return refused(input.actionId, 'human_check')
  }
  if (verdict === 'unavailable') input.onGuard?.('human_check_open')
  // The card form's handle (#582), made only while prepayments may run: the command asks a
  // prepayment only when it gets the hash.
  const handle = input.prepaymentsAllowed === true ? randomBytes(16).toString('base64url') : null
  const { result } = await applyService(
    pool,
    {
      type: 'reservation.request',
      actionId: input.actionId,
      serviceDate: input.serviceDate,
      partySize: input.partySize,
      guestName: input.guestName,
      phone: input.phone,
      email: input.email,
      note: input.note,
      ...(input.areaId == null ? {} : { areaId: input.areaId }),
      ...(input.spotIds === undefined || input.spotIds.length === 0
        ? {}
        : { spotIds: [...input.spotIds] }),
      ...(handle === null ? {} : { prepaymentHandleHash: hashPaymentHandle(handle) }),
      ...(input.receiptByEmail === true ? { receiptByEmail: true } : {}),
      ...(input.seenPrepaymentMinor === undefined
        ? {}
        : { seenPrepaymentMinor: input.seenPrepaymentMinor }),
    },
    {
      tenantId: input.tenantId,
      venueId: input.venueId,
      origin: 'guest',
      actor: { kind: 'guest' },
      jobId: input.jobId ?? `guest-booking-${randomUUID()}`,
      via: 'guest_page',
      ...(input.now === undefined ? {} : { now: input.now }),
    },
    {
      ...(input.guestLinkKey === undefined ? {} : { guestLinkKey: input.guestLinkKey }),
      ...(input.queueJobs === undefined ? {} : { queueJobs: input.queueJobs }),
    },
  )
  const asked = result.status === 'accepted' && typeof result.details.prepaymentId === 'string'
  return handle !== null && asked ? { ...result, prepaymentHandle: handle } : result
}

/** How a guest's booking reads through his own link (#579): nothing about anyone else. */
/** `charged`: after the ending, so it stands alone, and nothing is asked while the charge stands. */
type GuestLinkEnding = 'not_charged' | 'checking' | 'charged'

export interface GuestLinkBooking {
  readonly venueName: string
  /** The night, as the venue's service day. */
  readonly night: string
  /** The hour the booking starts, on the venue's clock (`HH:MM`). */
  readonly time: string
  readonly partySize: number | null
  /** The spots it holds now, by the plan's names; none before the club gives it any. */
  readonly spots: readonly string[]
  readonly state: GuestBookingState
  /** True while its night is still to come and it is asked for or booked. */
  readonly canCancel: boolean
  /** True once its night has started: a change is a call to the club. */
  readonly nightStarted: boolean
  /**
   * The prepayment the club asks of this booking (#583), while it reads "Prepayment pending":
   * the amount, whether the guest may pay it here now (the platform's gate open, the booking
   * still ahead), and whether the venue can email its receipt (#668: the pay step offers "Email me
   * the receipt" by the booking page's own rule, `venueEmailsPrepaymentReceipt`). Null where none
   * is asked, or the card already holds it.
   */
  readonly prepayment: {
    readonly amountMinor: number
    readonly currency: string
    readonly canPay: boolean
    readonly receiptEmail: boolean
  } | null
  /**
   * How the prepayment ended when Restro lost access to the payment account (D213), or that it was
   * charged after such an ending (#1290); else absent.
   */
  readonly prepaymentEnded?: GuestLinkEnding
  /**
   * How a prepayment not settled yet stands while the venue's card payments are stopped (#1290),
   * with the amount asked; else absent. Its line replaces the pay step.
   */
  readonly prepaymentStopped?: {
    readonly state: GuestPrepaymentStop
    readonly amountMinor: number
    readonly currency: string
  }
  /** What the prepayment took, once all of it is refunded (#1388); else absent. */
  readonly prepaymentRefunded?: {
    readonly amountMinor: number
    readonly currency: string
  }
}

/**
 * The booking a guest's link opens, or null for every token that opens none: unknown, malformed,
 * taken out of the book, past its days, of another venue, or made under another key. The token is
 * hashed whatever it is, the hash looked up, the stored hash compared in constant time and the
 * token checked against the current key, so each of those takes the same path. The token is never
 * logged.
 */
export async function readGuestBooking(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly token: string
    /** GUEST_LINK_KEY; without it no link opens. */
    readonly guestLinkKey: string | undefined
    readonly now: Date
    /** Whether the platform lets prepayments run here (`prepaymentsAllowed`, #583). */
    readonly prepaymentsAllowed?: boolean
  },
): Promise<GuestLinkBooking | null> {
  const hash = guestLinkTokenHash(input.token)
  return withTenant(pool, input.tenantId, async (tx) => {
    const [venue] = await tx
      .select({
        name: venues.name,
        timezone: venues.timezone,
        serviceDayEndsAt: venues.serviceDayEndsAt,
      })
      .from(venues)
      .where(and(eq(venues.id, input.venueId), isNull(venues.archivedAt)))
    const [row] = await tx
      .select({
        id: reservations.id,
        status: reservations.status,
        serviceDate: reservations.serviceDate,
        startsAt: reservations.startsAt,
        partySize: reservations.partySize,
        guestTokenHash: reservations.guestTokenHash,
        prepayState: reservations.prepayState,
        prepayMethod: reservations.prepayMethod,
        prepayMinor: reservations.prepayMinor,
        prepayCurrency: reservations.prepayCurrency,
        payment: {
          id: payments.id,
          state: payments.state,
          reason: payments.reason,
          captureBefore: payments.captureBefore,
          capturedMinor: payments.capturedMinor,
          refundedMinor: payments.refundedMinor,
          heldMinor: refundsHeldSql,
          currency: payments.currency,
          // Read for the stop alone (#1290): neither leaves this function.
          providerKind: payments.providerKind,
          providerAccountRef: payments.providerAccountRef,
        },
      })
      .from(reservations)
      .leftJoin(
        payments,
        and(
          eq(payments.id, reservations.prepayPaymentId),
          eq(payments.venueId, reservations.venueId),
        ),
      )
      .where(
        and(
          eq(reservations.venueId, input.venueId),
          eq(reservations.guestTokenHash, hash),
          eq(reservations.kind, 'booking'),
          isNull(reservations.deletedAt),
        ),
      )
      .limit(1)
    const same = guestLinkHashesEqual(row?.guestTokenHash ?? null, hash)
    // The stored hash alone opens nothing: the token must also be the current key's for this
    // booking, so a changed key revokes every link already sent.
    const fits = guestLinkTokenFits(input.guestLinkKey, row?.id ?? '', input.token)
    if (venue === undefined || row === undefined || !same || !fits) return null
    const today = serviceDate(input.now, venue.timezone, venue.serviceDayEndsAt.slice(0, 5))
    if (guestLinkExpired(row.serviceDate, today)) return null
    // Only a booking a prepayment was made for can have one charged late.
    const late =
      row.payment === null
        ? undefined
        : (await bookingLateCharges(tx, input.venueId, [row.id])).get(row.id)
    const found = { ...row, lateCharge: lateChargeFact(late, row.payment?.id ?? null) }
    const held = await tx
      .select({ name: spots.name })
      .from(reservationSpots)
      .innerJoin(spots, eq(spots.id, reservationSpots.spotId))
      .where(and(eq(reservationSpots.reservationId, found.id), isNull(reservationSpots.releasedAt)))
    const clock = wallClock(found.startsAt, venue.timezone)
    const asked = guestLinkPrepaymentOf(found, input.prepaymentsAllowed === true, input.now)
    const stopped = await guestLinkStopOf(
      { tx, venueId: input.venueId },
      found,
      asked?.canPay === true,
      input.now,
    )
    const prepayment = asked === null || stopped === undefined ? asked : { ...asked, canPay: false }
    const ended = guestLinkEndedOf(found, input.now)
    const refunded =
      found.lateCharge === 'returned' && found.prepayMethod === null
        ? lateRefundOf(late, found.payment?.id)
        : guestLinkRefundedOf(found.payment)
    return {
      venueName: venue.name,
      night: found.serviceDate,
      time: `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`,
      partySize: found.partySize,
      // "Bar 2" before "Bar 10": the names in the order a person counts them.
      spots: [...new Set(held.map((spot) => spot.name))].sort((a, b) =>
        a.localeCompare(b, 'bg', { numeric: true }),
      ),
      state: guestBookingStateOf(found.status),
      canCancel: guestCanCancel(found, today),
      nightStarted: found.serviceDate <= today,
      prepayment:
        prepayment === null
          ? null
          : {
              ...prepayment,
              receiptEmail:
                prepayment.canPay && (await venueEmailsPrepaymentReceipt(tx, input.venueId)),
            },
      ...(ended === null ? {} : { prepaymentEnded: ended }),
      ...(stopped === undefined ? {} : { prepaymentStopped: stopped }),
      ...(refunded === null ? {} : { prepaymentRefunded: refunded }),
    }
  })
}

/**
 * How a prepayment not settled yet stands on the guest's link while card payments are stopped
 * (#1290), or undefined: none asked, money on the record, ended, or paying works. Before the guest
 * opened a card form there is something to say only where the link would offer to pay.
 */
async function guestLinkStopOf(
  reads: Parameters<typeof prepaymentStop>[0],
  found: PrepaymentFacts & {
    readonly prepayMinor: number | null
    readonly prepayCurrency: string | null
    readonly payment: StoppablePrepayment | null
  },
  payable: boolean,
  now: Date,
): Promise<GuestLinkBooking['prepaymentStopped']> {
  if (found.prepayMinor === null || found.prepayCurrency === null) return undefined
  if (!['pending', 'held', 'checking'].includes(prepaymentLife(found, now))) return undefined
  const open =
    found.payment !== null && !isFinalPaymentState(found.payment.state) ? found.payment : null
  if (open === null && !payable) return undefined
  const state = await prepaymentStop(reads, open, now)
  return state === undefined
    ? undefined
    : { state, amountMinor: found.prepayMinor, currency: found.prepayCurrency }
}

/**
 * What a prepayment took, where all of it is refunded since (#1388); null for any other, one whose
 * refund the provider still holds among them (#1398).
 */
function guestLinkRefundedOf(
  payment:
    | (RefundedRow & {
        readonly state: string
        readonly capturedMinor: number | null
        readonly currency: string
      })
    | null,
): GuestLinkBooking['prepaymentRefunded'] | null {
  if (payment === null || payment.state !== 'captured' || payment.capturedMinor === null)
    return null
  if (!refundMadeInFull(payment)) return null
  return { amountMinor: payment.capturedMinor, currency: payment.currency }
}

/** What a charge that came after the prepayment's ending took, once all of it is given back (#1290). */
function lateRefundOf(
  late: BookingLateCharge | undefined,
  paymentId: string | undefined,
): GuestLinkBooking['prepaymentRefunded'] | null {
  const returned = paymentId === undefined ? undefined : late?.returned.get(paymentId)
  return returned === undefined
    ? null
    : { amountMinor: returned.minor, currency: returned.currency }
}

/**
 * The line a guest's link shows of a prepayment that ended because Restro lost access to the venue's
 * payment account (D213), or that a person closed as unresolved (D214: nobody knows either), or
 * null: not once the club put money on the record, nor once it asked again after a prepayment that
 * was not charged. One charged after all says that, whatever was asked since and however the booking
 * stands, until it is given back in full (#1290).
 */
function guestLinkEndedOf(found: PrepaymentFacts, now: Date): GuestLinkEnding | null {
  const life = prepaymentLife(found, now)
  if (life === 'charged_late') return 'charged'
  if (found.lateCharge === 'returned') return null
  if (life === 'unknown') return 'checking'
  const ending = found.payment === null ? null : accessLostEnding(found.payment.state)
  return ending === 'not_charged' && life === 'released' ? 'not_charged' : null
}

/**
 * The prepayment a guest's link shows (#583): only one that reads "Prepayment pending" (asked, the
 * card not held, no money on the record), and never one nobody knows the outcome of (D213). The
 * guest may pay it while the booking is still ahead.
 */
function guestLinkPrepaymentOf(
  found: {
    readonly status: string
    readonly prepayState: string
    readonly prepayMethod: string | null
    readonly prepayMinor: number | null
    readonly prepayCurrency: string | null
    readonly payment: PrepaymentFacts['payment']
    readonly lateCharge: PrepaymentFacts['lateCharge']
  },
  allowed: boolean,
  now: Date,
): Omit<NonNullable<GuestLinkBooking['prepayment']>, 'receiptEmail'> | null {
  if (found.prepayMinor === null || found.prepayCurrency === null) return null
  const life = prepaymentLife(found, now)
  if (life !== 'pending') return null
  return {
    amountMinor: found.prepayMinor,
    currency: found.prepayCurrency,
    canPay: allowed && paymentLinkOffered(life, found.status),
  }
}

/** What the Cancel of a guest's link carries, as the API parsed it. */
export interface GuestCancelInput {
  readonly tenantId: string
  readonly venueId: string
  /** The link's token, from the page's path. Hashed here; never logged, never in a command. */
  readonly token: string
  /** GUEST_LINK_KEY; without it no link opens, so every cancel is refused `link_unknown`. */
  readonly guestLinkKey: string | undefined
  readonly actionId: string
  /** Turnstile's token; without it the cancel is refused `human_check`. */
  readonly humanToken?: string
  /** Turnstile's siteverify; without it every cancel fails the check (fail closed). */
  readonly humanCheck?: HumanCheck
  /** Counts a check that failed, or that let a cancel through while siteverify was down. */
  readonly onGuard?: (kind: 'human_check_failed' | 'human_check_open') => void
  /** Queues the cancellation's email in the command's own transaction (#592). */
  readonly queueJobs?: ServiceOptions['queueJobs']
  readonly now?: Date
  readonly jobId?: string
}

/**
 * The guest calls his booking off from his link: Turnstile first, then the link must open (the
 * token is the current key's for that booking), then `reservation.guest_cancel` as a guest command
 * with the token's hash. The answer is the command's.
 */
export async function cancelGuestBooking(
  pool: DbPool,
  input: GuestCancelInput,
): Promise<ServiceResult> {
  const token = input.humanToken
  const verdict =
    token === undefined || input.humanCheck === undefined
      ? 'failed'
      : await input.humanCheck(token, input.actionId, 'booking_cancel')
  if (verdict === 'failed') {
    input.onGuard?.('human_check_failed')
    return refused(input.actionId, 'human_check')
  }
  if (verdict === 'unavailable') input.onGuard?.('human_check_open')
  // The link must open first: a token made under another key (the key changed since) is refused
  // as an unknown one, with the same code, before the command is issued.
  const opens = await readGuestBooking(pool, {
    tenantId: input.tenantId,
    venueId: input.venueId,
    token: input.token,
    guestLinkKey: input.guestLinkKey,
    now: input.now ?? new Date(),
  })
  if (opens === null) return refused(input.actionId, 'link_unknown')
  const { result } = await applyService(
    pool,
    {
      type: 'reservation.guest_cancel',
      actionId: input.actionId,
      tokenHash: guestLinkTokenHash(input.token),
    },
    {
      tenantId: input.tenantId,
      venueId: input.venueId,
      origin: 'guest',
      actor: { kind: 'guest' },
      jobId: input.jobId ?? `guest-booking-${randomUUID()}`,
      via: 'guest_page',
      ...(input.now === undefined ? {} : { now: input.now }),
    },
    input.queueJobs === undefined ? {} : { queueJobs: input.queueJobs },
  )
  return result
}

/** What the pay step of a guest's link carries (#583), as the Cancel's. */
export type GuestPayInput = GuestCancelInput & {
  /** Whether the platform lets prepayments run here (`prepaymentsAllowed`); off refuses the step. */
  readonly prepaymentsAllowed?: boolean
  /** The guest ticked "Email me the receipt" on the pay step (#668). */
  readonly receiptByEmail?: boolean
}

/**
 * The guest pays the prepayment from the guest's own link (#583): Turnstile first (the booking
 * page's own check: paying is part of the booking), then the link must open, then
 * `reservation.guest_pay` as
 * a guest command with the token's hash and a new payment handle. The handle is the page's secret
 * for its card form, given once and never stored (only its hash, D127 2.2); from then on the page
 * follows the prepayment as the booking page does (`readBookingPrepayment`).
 */
export async function payGuestBooking(
  pool: DbPool,
  input: GuestPayInput,
): Promise<BookingRequestResult> {
  const token = input.humanToken
  const verdict =
    token === undefined || input.humanCheck === undefined
      ? 'failed'
      : await input.humanCheck(token, input.actionId, 'booking')
  if (verdict === 'failed') {
    input.onGuard?.('human_check_failed')
    return refused(input.actionId, 'human_check')
  }
  if (verdict === 'unavailable') input.onGuard?.('human_check_open')
  const opens = await readGuestBooking(pool, {
    tenantId: input.tenantId,
    venueId: input.venueId,
    token: input.token,
    guestLinkKey: input.guestLinkKey,
    now: input.now ?? new Date(),
  })
  if (opens === null) return refused(input.actionId, 'link_unknown')
  if (input.prepaymentsAllowed !== true) return refused(input.actionId, 'prepayment_off')
  const handle = randomBytes(16).toString('base64url')
  const { result } = await applyService(
    pool,
    {
      type: 'reservation.guest_pay',
      actionId: input.actionId,
      tokenHash: guestLinkTokenHash(input.token),
      handleHash: hashPaymentHandle(handle),
      receiptByEmail: input.receiptByEmail === true,
    },
    {
      tenantId: input.tenantId,
      venueId: input.venueId,
      origin: 'guest',
      actor: { kind: 'guest' },
      jobId: input.jobId ?? `guest-booking-${randomUUID()}`,
      via: 'guest_page',
      ...(input.now === undefined ? {} : { now: input.now }),
    },
    input.queueJobs === undefined ? {} : { queueJobs: input.queueJobs },
  )
  const asked = result.status === 'accepted' && typeof result.details.prepaymentId === 'string'
  return asked ? { ...result, prepaymentHandle: handle } : result
}

/** A payment handle's shape: 16 random bytes, base64url (as the table's, `guest.ts`). */
const PREPAYMENT_HANDLE = /^[A-Za-z0-9_-]{22}$/

/** How a booking's prepayment stands, as the booking page shows it (the shell's states). */
export type BookingPrepaymentStanding =
  | 'preparing'
  | 'form'
  | 'held'
  | 'taken'
  | 'released'
  | 'not_taken'
  | 'not_charged'
  | 'checking'
  | 'charged'

/** The booking page's prepayment, by its handle: how it stands, and the card form's values. */
export interface BookingPrepaymentRead {
  readonly state: BookingPrepaymentStanding
  /**
   * This payment's own amount (once taken, what was taken), with the club's wording as it stands
   * now; null for no amount.
   */
  readonly terms: Pick<
    NonNullable<BookingFile['prepayment']>,
    'amount_minor' | 'currency' | 'wording' | 'refund_wording'
  > | null
  readonly form: { readonly provider: string; readonly values: Record<string, string> } | null
  /** How it stands while the venue's card payments are stopped (#1290); absent while they work. */
  readonly stopped?: GuestPrepaymentStop
  /** All of what was taken is refunded (#1388). */
  readonly refundedInFull?: true
}

/**
 * A payment state as the page shows it. Every state is named, so a new one fails the type check
 * here: `preparing` keeps the page asking, and no ended payment may read so by falling through.
 */
function standingOf(
  payment: { readonly state: string; readonly reason: string | null },
  hasForm: boolean,
): BookingPrepaymentStanding {
  if (prepaymentNotTaken(payment)) return 'not_taken'
  switch (payment.state as (typeof PAYMENT_STATES)[number]) {
    case 'awaiting_guest':
      return hasForm ? 'form' : 'preparing'
    case 'held':
      return 'held'
    case 'captured':
      return 'taken'
    case 'capture_failed':
      return 'not_taken'
    case 'released':
    case 'cancelling':
      return 'released'
    // Restro lost access to the venue's payment account (D213): the club writes to the guest.
    case 'not_charged':
      return 'not_charged'
    case 'outcome_unknown':
      return 'checking'
    case 'requested':
    case 'priced':
    case 'queued':
    case 'isolated':
    case 'entered':
    case 'checked':
    case 'closed':
    case 'unconfirmed':
    case 'stranded':
      return 'preparing'
  }
}

/**
 * The prepayment the page's handle names (#582), or null for none of this venue's (an unknown
 * handle reads as nothing, so nothing says whether another exists). Only a prepayment: a table's
 * payment never answers here. Its next step is queued as the table's poll queues one: the prepare
 * while it is priced or cancelling, the check once the card form's time is over; `returned` (the
 * guest is back from the card form) queues the check at once.
 */
export async function readBookingPrepayment(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly handle: string
    readonly returned?: boolean
    readonly queuePayment?: QueuePayment
  },
): Promise<BookingPrepaymentRead | null> {
  if (!PREPAYMENT_HANDLE.test(input.handle)) return null
  const handleHash = hashPaymentHandle(input.handle)
  const found = await withTenant(pool, input.tenantId, async (tx) => {
    const [row] = await tx
      .select({
        id: payments.id,
        state: payments.state,
        providerKind: payments.providerKind,
        providerAccountRef: payments.providerAccountRef,
        captureBefore: payments.captureBefore,
        formValues: payments.formValues,
        sessionEndsAt: payments.sessionEndsAt,
        reason: payments.reason,
        amountMinor: payments.amountMinor,
        capturedMinor: payments.capturedMinor,
        refundedMinor: payments.refundedMinor,
        heldMinor: refundsHeldSql,
        currency: payments.currency,
        reservationId: payments.reservationId,
        recordedMethod: reservations.prepayMethod,
      })
      .from(payments)
      .leftJoin(
        reservations,
        and(
          eq(reservations.id, payments.reservationId),
          eq(reservations.venueId, payments.venueId),
        ),
      )
      .where(
        and(
          eq(payments.handleHash, handleHash),
          eq(payments.venueId, input.venueId),
          eq(payments.kind, 'prepayment'),
        ),
      )
    if (row === undefined) return null
    const [settings] = await tx
      .select({ online: reservationSettings.online })
      .from(reservationSettings)
      .where(eq(reservationSettings.venueId, input.venueId))
    const now = new Date()
    const late =
      row.reservationId === null
        ? undefined
        : (await bookingLateCharges(tx, input.venueId, [row.reservationId])).get(row.reservationId)
    // Its own late charge, or another prepayment's until the money is on the booking's record.
    const charged =
      late !== undefined &&
      (late.standing.includes(row.id) || (late.standing.length > 0 && row.recordedMethod === null))
    return {
      row,
      online: readOnlineSettings(settings?.online),
      charged,
      returned: charged ? undefined : late?.returned.get(row.id),
      stopped: charged ? undefined : await prepaymentStop({ tx, venueId: input.venueId }, row, now),
      now,
    }
  })
  if (found === null) return null
  const { row, online, now, charged, returned } = found
  const target = { tenantId: input.tenantId, venueId: input.venueId, paymentId: row.id }
  const overdue =
    row.state === 'awaiting_guest' &&
    row.sessionEndsAt !== null &&
    row.sessionEndsAt.getTime() <= now.getTime()
  const job =
    row.state === 'priced' || row.state === 'cancelling'
      ? 'prepare'
      : row.state === 'awaiting_guest' && (overdue || input.returned === true)
        ? 'check'
        : null
  if (job !== null) await input.queuePayment?.(target, job)
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(row.formValues ?? {})) {
    if (typeof value === 'string') values[key] = value
  }
  const atForm = !charged && row.state === 'awaiting_guest' && Object.keys(values).length > 0
  // Once taken, the amount is what was taken: the club may have taken less than the card held.
  const amountMinor =
    returned?.minor ??
    (row.state === 'captured' ? (row.capturedMinor ?? row.amountMinor) : row.amountMinor)
  return {
    state: charged ? 'charged' : returned !== undefined ? 'taken' : standingOf(row, atForm),
    terms:
      amountMinor === null
        ? null
        : {
            amount_minor: Number(amountMinor),
            currency: row.currency,
            wording: { ...online.prepaymentWording },
            refund_wording: { ...online.refundWording },
          },
    form: atForm ? { provider: row.providerKind, values } : null,
    ...(found.stopped === undefined ? {} : { stopped: found.stopped }),
    ...(returned !== undefined || (row.state === 'captured' && refundMadeInFull(row))
      ? { refundedInFull: true as const }
      : {}),
  }
}
