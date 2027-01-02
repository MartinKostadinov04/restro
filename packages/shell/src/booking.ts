// The booking page's contract (#577; spec #322 Implementation Decisions 1, stories 1–9, 32, 33): what
// the host gives a face that draws the page `/book/<organisation>/<venue>`, the wire shapes of the
// two booking endpoints, and the words. Pure: no I/O, no React; the clock is an input.
//
// The page shows only what the published files say (rule 4): the venue's booking file
// `b/<venue id>.json` (its name, the switch, its hours and closed dates) and the menu's snapshot
// (the venue's Style). The one thing it asks the server is "can this night be booked"
// (`GET /api/booking/night`); the request itself goes to `POST /api/booking`, behind Turnstile.
// A guest never names a status or a time: the command decides them. Where the venue offers it
// (#580), the guest also chooses an Area, or picks his own spots on the plan the file publishes,
// and the night's answer then says free or taken per spot (and nothing else, story 32).
//
// The screen is optional in a face (`BookingHostProps` is its own component, apart from the
// menu's `FaceHostProps`); a face without it gets the host's "online booking is not available".

import {
  BOOKING_SPOTS_PICKED_MAX,
  type BookingCalendar,
  type BookingFile,
  type BookingGuestMay,
  CURRENCIES,
  type Currency,
  formatMoney,
  GUEST_BOOKING_STATES,
  idSchema,
  isServiceDay,
  type Locale,
  localeToBcp47,
  offeredBookingNights,
  planExtent,
  type SpotPlace,
  type SpotSymbol,
} from '@restro/core'
import { z } from 'zod'

/** The most spots one request picks (the file's own cap), for a face to stop the picker at. */
export { BOOKING_SPOTS_PICKED_MAX }

import { type AmountChange, AmountChangedRefusalSchema } from './amount-change'
import type { VenueLegal } from './legal-links'
import { PREPAYMENT_STOPS, type PrepaymentStop } from './service-vocabulary'
import type { PayFormSlot } from './services'
import { type BookingStrings, stringsFor } from './strings'
import type { ViewModel } from './view-model'

/** The longest a field of the form may be, as the command takes it. */
export const BOOKING_LIMITS = {
  partySize: 50,
  name: 80,
  phoneMin: 6,
  phone: 40,
  email: 200,
  note: 500,
} as const

/** The longest Turnstile token (Cloudflare's siteverify: 2048 characters). */
const HUMAN_TOKEN_MAX = 2_048

/** The largest request body the booking endpoint reads, in bytes. */
export const BOOKING_API_MAX_BYTES = 4 * 1024

const DaySchema = z.string().refine(isServiceDay, 'a service day (YYYY-MM-DD)')

/** What the narrow endpoint answers about a night: bookable, or why not. */
export const BOOKING_NIGHT_ANSWERS = [
  'open',
  'closed_date',
  'outside_hours',
  'past',
  'too_far',
  'booking_off',
] as const

export type BookingNightAnswer = (typeof BOOKING_NIGHT_ANSWERS)[number]

/** `GET /api/booking/night?organization=<tn_>&venue=<vn_>&night=<YYYY-MM-DD>`. */
export const BookingNightQuerySchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  night: DaySchema,
})

/** Whether one spot can be booked on the night (#580): free or taken, nothing more. */
export const BOOKING_SPOT_STATES = ['free', 'taken'] as const

export type BookingSpotState = (typeof BOOKING_SPOT_STATES)[number]

/**
 * Its answer: the night and what it is, and (only where the page offers "pick their own spot"
 * and the night is open) free or taken per spot id (#580). Nothing else: no count, no name, no
 * hour, no party (story 32).
 */
export const BookingNightReplySchema = z.strictObject({
  night: DaySchema,
  answer: z.enum(BOOKING_NIGHT_ANSWERS),
  spots: z.record(idSchema('sp'), z.enum(BOOKING_SPOT_STATES)).optional(),
})

export type BookingNightReply = z.output<typeof BookingNightReplySchema>

/** What the guest fills in. The email is always asked (the club answers by email). */
export const BookingFormSchema = z.strictObject({
  night: DaySchema,
  partySize: z.int().min(1).max(BOOKING_LIMITS.partySize),
  name: z.string().trim().min(1).max(BOOKING_LIMITS.name),
  phone: z.string().trim().min(BOOKING_LIMITS.phoneMin).max(BOOKING_LIMITS.phone),
  email: z.email().max(BOOKING_LIMITS.email),
  note: z.string().trim().max(BOOKING_LIMITS.note).nullable(),
  /** The Area asked for, where the page offers Areas (#580); null for none. */
  areaId: idSchema('ar').nullable(),
  /** The spots the guest picked, where the page offers spots (#580); empty for none. */
  spotIds: z.array(idSchema('sp')).max(BOOKING_SPOTS_PICKED_MAX),
  /**
   * The guest ticked "Email me the receipt" for his prepayment (#585, D175), where the page
   * offers it; false for none. A page published before #585 sends none.
   */
  receiptByEmail: z.boolean().default(false),
})

export type BookingForm = z.output<typeof BookingFormSchema>

/** `POST /api/booking`: the form, the venue, the page's action id and Turnstile's token. */
export const BookingRequestSchema = BookingFormSchema.extend({
  // A page published before #580 sends neither.
  areaId: idSchema('ar').nullable().default(null),
  spotIds: z.array(idSchema('sp')).max(BOOKING_SPOTS_PICKED_MAX).default([]),
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  /** Made once per form by the page: a retry of the same request is the same request. */
  actionId: z.uuid(),
  humanToken: z.string().min(1).max(HUMAN_TOKEN_MAX).optional(),
  /**
   * The prepayment the page showed, in minor units, 0 where it showed none: compared with what the
   * booking would be asked and never charged (D222 point 6). A page that sends none is refused as
   * out of date.
   */
  seenPrepaymentMinor: z.int().nonnegative().optional(),
})

export type BookingRequest = z.output<typeof BookingRequestSchema>

/** Why a request was not taken, as the page words it. */
export const BOOKING_REFUSALS = [
  'booking_off',
  'closed_night',
  'outside_hours',
  'too_far',
  'night_passed',
  'invalid_phone',
  'human_check',
  'rate_limited',
  'invalid_request',
  /** The body was past the route's cap (413), as ordering names it; worded as `invalid_request`. */
  'too_large',
  'unavailable',
  'spot_taken',
  'already_requested',
  /** The page sent no amount to compare (D222): one opened before prepayments were confirmed. */
  'page_outdated',
] as const

export type BookingRefusal = (typeof BOOKING_REFUSALS)[number]

/**
 * `POST /api/booking`'s answer: the request is with the club, or why not. No id goes back.
 * `confirmed`: the booking confirmed itself, the guest having picked his own spot (#580, D136).
 */
export const BookingReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    confirmed: z.boolean().optional(),
    /**
     * The prepayment the request asked (#582): the page's own handle for its card form, given once
     * (only its hash is stored, D127 2.2). The page sends it back in `X-Restro-Payment`.
     */
    prepayment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).optional(),
  }),
  z.discriminatedUnion('refusal', [
    z.strictObject({ ok: z.literal(false), refusal: z.enum(BOOKING_REFUSALS) }),
    // The prepayment is not the one the page showed: the guest confirms the new one (D222 point 6).
    AmountChangedRefusalSchema,
  ]),
])

export type BookingReply = z.output<typeof BookingReplySchema>

// ─── The booking's prepayment (#582; D136) ──────────────────────────────────────────────────────
// Where the venue asks for one, the booking file names the amount and the club's words, the form
// shows them before the guest sends, and the request's answer carries the card form's handle. The
// page then asks `GET /api/booking/payment?organization=<tn_>&venue=<vn_>` (the handle in
// `X-Restro-Payment`) how it stands, mounts the provider's card form when the answer has it, and
// says `POST` to the same address when the guest is back from it. The card is only held at
// booking; Confirm takes it, Decline lets it go (D136). The page never decides an outcome (D72).

/**
 * How a booking's prepayment stands, as the page shows it. Two are endings the club writes to the
 * guest about: `not_charged`, nothing was taken before the club's account removed Restro (D213), and
 * `checking`, nobody here knows, for that reason or because the payment was closed with no answer
 * (D214). `charged` may follow either: the provider said later that the card was charged (#1290).
 */
export const BOOKING_PREPAYMENT_STATES = [
  'preparing',
  'form',
  'held',
  'taken',
  'released',
  'not_taken',
  'not_charged',
  'checking',
  'charged',
] as const

export type BookingPrepaymentState = (typeof BOOKING_PREPAYMENT_STATES)[number]

/** The query of the prepayment's endpoint: the venue it is of. */
export const BookingPaymentQuerySchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
})

/**
 * `GET /api/booking/payment`'s answer: where it stands, the card form's values at the form, and
 * the prepayment's own terms. The page's file is read once, so it may be older than the club's
 * setting: what this payment asks for comes from here (#1283).
 */
export const BookingPaymentReplySchema = z.strictObject({
  state: z.enum(BOOKING_PREPAYMENT_STATES),
  terms: z
    .strictObject({
      amount_minor: z.int().min(1),
      currency: z.string().regex(/^[A-Z]{3}$/),
      wording: z.record(z.string(), z.string()),
      refund_wording: z.record(z.string(), z.string()),
    })
    .nullable()
    .default(null),
  form: z
    .strictObject({
      provider: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
      values: z.record(z.string(), z.string()),
    })
    .nullable(),
  /** Card payments are stopped at the venue: how this prepayment stands until they work (#1290). */
  stopped: z.enum(PREPAYMENT_STOPS).optional(),
  /** All of what was taken is refunded (#1388). */
  refundedInFull: z.literal(true).optional(),
})

export type BookingPaymentReply = z.output<typeof BookingPaymentReplySchema>

/** The prepayment as the form shows it: the amount as text, and the club's words for it. */
export interface BookingPrepaymentView {
  /** The amount, formatted for the guest's language ("20,00 €"). */
  readonly amount: string
  /** The club's prepayment wording in the guest's language (or the club's first), or null. */
  readonly wording: string | null
  /** The club's refund wording, likewise. */
  readonly refundWording: string | null
  /** The venue can email the prepayment's receipt (#585): the form offers the tick. */
  readonly receiptEmail: boolean
}

/** The club's words in the guest's language: his own, else Bulgarian, else the first there is. */
function wordingIn(words: Readonly<Record<string, string>>, locale: Locale): string | null {
  const language = locale.slice(0, 2)
  const text = words[language] ?? words.bg ?? Object.values(words)[0] ?? ''
  return text.trim() === '' ? null : text
}

/** The file's prepayment as the form shows it, or null where none is asked. */
export function bookingPrepaymentViewOf(
  file: Pick<BookingFile, 'prepayment'>,
  locale: Locale,
): BookingPrepaymentView | null {
  const prepayment = file.prepayment
  if (prepayment === null) return null
  const currency = prepayment.currency as Currency
  if (!CURRENCIES.includes(currency)) return null
  return {
    amount: formatMoney(prepayment.amount_minor, currency, locale),
    wording: wordingIn(prepayment.wording, locale),
    refundWording: wordingIn(prepayment.refund_wording, locale),
    receiptEmail: prepayment.receipt_email,
  }
}

/** What the form shows as the prepayment, in minor units: 0 where it shows none. */
export function shownPrepaymentMinor(
  file: Pick<BookingFile, 'prepayment'> | null,
  locale: Locale,
): number {
  if (file === null || bookingPrepaymentViewOf(file, locale) === null) return 0
  return file.prepayment?.amount_minor ?? 0
}

/** A changed prepayment as the page shows it. */
export function prepaymentChangeViewOf(
  change: AmountChange,
  locale: Locale,
): BookingPrepaymentChange {
  const text = (minor: number) => (minor === 0 ? null : formatMoney(minor, change.currency, locale))
  return { was: text(change.oldMinor), now: text(change.newMinor) }
}

/**
 * The form's prepayment once the server answered with a newer amount (D222 point 6): the club's
 * words stay as the published file has them, and none is shown where nothing is asked any more.
 */
export function prepaymentViewAfter(
  shown: BookingPrepaymentView | null,
  change: AmountChange,
  locale: Locale,
): BookingPrepaymentView | null {
  const { now } = prepaymentChangeViewOf(change, locale)
  if (now === null) return null
  return {
    wording: null,
    refundWording: null,
    receiptEmail: false,
    ...shown,
    amount: now,
  }
}

/** The terms the server's payment answer carries, as the page shows them; null where it has none. */
export function bookingPaymentTermsOf(
  reply: Pick<BookingPaymentReply, 'terms'>,
  locale: Locale,
): BookingPrepaymentView | null {
  if (reply.terms === null) return null
  // The receipt's tick belongs to the request form, which is behind the guest by now.
  return bookingPrepaymentViewOf({ prepayment: { ...reply.terms, receipt_email: false } }, locale)
}

/** A refusal code from the command, as the page's words know it; anything else is `unavailable`. */
export function bookingRefusalOf(code: string): BookingRefusal {
  // A spot gone from the plan since the page read it is, to the guest, a spot he cannot have: the
  // page reads the night again and shows the plan as it is (#580).
  if (code === 'spot_missing') return 'spot_taken'
  return (BOOKING_REFUSALS as readonly string[]).includes(code)
    ? (code as BookingRefusal)
    : 'unavailable'
}

/** One night the page offers: its day, its label in the guest's language, and whether it is open. */
export interface BookingNight {
  readonly date: string
  readonly label: string
  /** False for a night the club closed: offered, marked closed, refused if chosen. */
  readonly open: boolean
}

/** An Area the guest may ask for (#580). */
export interface BookingAreaView {
  readonly id: string
  readonly name: string
}

/** A spot as the plan draws it (#580), its place in per cent of its plan's box. */
export interface BookingSpotView {
  readonly id: string
  readonly name: string
  readonly symbol: SpotSymbol
  readonly seats: number | null
  /** The name of the Area its Table belongs to; null for none. */
  readonly area: string | null
  readonly shape: SpotPlace['shape']
  readonly rotation: number
  /** Left, top, width and height, in per cent of the plan's box. */
  readonly box: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
  }
}

/** One floor plan as the page draws it (#580): its name, its proportions and its spots. */
export interface BookingPlanView {
  readonly id: string
  readonly name: string
  /** The plan box's height over its width, so the page keeps the drawing's proportions. */
  readonly aspect: number
  readonly spots: readonly BookingSpotView[]
}

/** What the booking page shows, from the venue's booking file. */
export interface BookingView {
  readonly locale: Locale
  readonly venueName: string
  /** False: the club takes no online bookings; the page says so and links nowhere. */
  readonly on: boolean
  readonly nights: readonly BookingNight[]
  /** What the guest may do beyond the night (#580). */
  readonly guestMay: BookingGuestMay
  /** The Areas a guest may ask for, where offered. */
  readonly areas: readonly BookingAreaView[]
  /** The plans a guest picks his spot on, where offered; the current one first. */
  readonly plans: readonly BookingPlanView[]
  /** The prepayment a booking asks for (#582), or null for none. */
  readonly prepayment: BookingPrepaymentView | null
}

/** The calendar of a published booking file. */
export function bookingCalendarOfFile(file: BookingFile): BookingCalendar {
  return {
    timeZone: file.time_zone,
    dayEndsAt: file.day_ends_at,
    hours: file.hours,
    closedDates: file.closed_dates,
  }
}

/** A night's label, "Fri, 28 Nov" in the guest's language; the day itself, never the clock's. */
export function bookingNightLabel(date: string, locale: Locale): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return new Intl.DateTimeFormat(localeToBcp47(locale), {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day, 12)))
}

/**
 * The booking page's view at `now`: the nights inside the venue's hours from today to the horizon,
 * the closed ones marked; none when the page is off.
 */
export function bookingViewOf(file: BookingFile, locale: Locale, now: Date): BookingView {
  const nights = file.on
    ? offeredBookingNights(now, bookingCalendarOfFile(file)).map((night) => ({
        date: night.date,
        label: bookingNightLabel(night.date, locale),
        open: night.verdict === 'open',
      }))
    : []
  const offered = file.on ? file.guest_may : 'night'
  return {
    locale,
    venueName: file.name,
    on: file.on,
    nights,
    guestMay: offered,
    areas: offered === 'area' ? file.areas.map(({ id, name }) => ({ id, name })) : [],
    plans: offered === 'spot' ? file.plans.map((plan) => bookingPlanViewOf(plan, file)) : [],
    prepayment: file.on ? bookingPrepaymentViewOf(file, locale) : null,
  }
}

/** Sent orders a per-cent figure to two places, so the markup carries short numbers. */
const percent = (part: number, whole: number) => Math.round((part / whole) * 10_000) / 100

/**
 * One plan of the file as the page draws it: each spot placed in per cent of the plan's own box
 * (`planExtent`, the box the staff plan draws in), so it scales to any width and keeps its shape.
 */
export function bookingPlanViewOf(
  plan: BookingFile['plans'][number],
  file: Pick<BookingFile, 'areas'>,
): BookingPlanView {
  const extent = planExtent(plan.spots)
  const areaNames = new Map<string, string>(file.areas.map((area) => [area.id, area.name]))
  return {
    id: plan.id,
    name: plan.name,
    aspect: extent.height / extent.width,
    spots: plan.spots.map((spot) => ({
      id: spot.id,
      name: spot.name,
      symbol: spot.symbol,
      seats: spot.seats,
      area: spot.area === null ? null : (areaNames.get(spot.area) ?? null),
      shape: spot.shape,
      rotation: spot.rotation,
      box: {
        left: percent(spot.x - extent.x, extent.width),
        top: percent(spot.y - extent.y, extent.height),
        width: percent(spot.width, extent.width),
        height: percent(spot.height, extent.height),
      },
    })),
  }
}

/**
 * Where the request stands: being filled in, on its way, at the prepayment's card form (#582: the
 * request is with the club, and the page waits for the card), with the club (the server said so),
 * or confirmed: a booking that confirmed itself, the guest having picked his own spot (#580).
 */
export type BookingStage = 'form' | 'sending' | 'paying' | 'sent' | 'confirmed'

/** What the host binds: its state to draw and the two things the page can ask (D72). */
export interface BookingBinding {
  readonly stage: BookingStage
  /** The last request's refusal, or null. */
  readonly refusal: BookingRefusal | null
  /**
   * The server's answer for the night last checked, or null before one; with free or taken per
   * spot where the page offers spots. Read again after a `spot_taken` refusal.
   */
  readonly night: BookingNightReply | null
  /** Asks the server whether a night can be booked (on choosing it). */
  readonly checkNight: (night: string) => void
  /** Sends the request. The page shows the answer screen only once the server took it. */
  readonly send: (form: BookingForm) => void
  /** How the request's prepayment stands (#582), as the server last said; null for none. */
  readonly prepayment?: BookingPrepaymentState | null
  /**
   * What this request's prepayment asks for, as the server last said; null or absent before its
   * first answer. It stands over the file's own, which may be from before the club set it (#1283).
   */
  readonly prepaymentTerms?: BookingPrepaymentView | null
  /**
   * Set while card payments are stopped at the venue (#1290): `prepaymentStopText` words it, in
   * place of the card form and of `prepayment`'s own line.
   */
  readonly prepaymentStopped?: PrepaymentStop | null
  /** True once all of what the prepayment took is refunded (#1388): `taken` no longer says it. */
  readonly prepaymentRefunded?: boolean
  /**
   * The card form's slot (#582), as the table's pay screen has it (`ServiceBinding.payForm`): the
   * face puts an empty element where the form belongs while `prepayment` is `form`, and the page
   * fills it. Absent where the host has no form.
   */
  readonly payForm?: PayFormSlot
  /**
   * The prepayment is not the one the page showed when the guest sent (D222 point 6): nothing was
   * sent, and the same form sent again carries the new one. Null or absent while there is nothing
   * to confirm. `booking.prepayment` is the new one from then on.
   */
  readonly prepaymentChange?: BookingPrepaymentChange | null
  /** Closes that question without sending; the form keeps everything typed. */
  readonly stepBack?: () => void
}

/** A changed prepayment as the page shows it: both amounts as text, null for none asked. */
export interface BookingPrepaymentChange {
  readonly was: string | null
  readonly now: string | null
}

// ─── The guest's own link (#579; spec #322 stories 8 and 34) ─────────────────────────────────────
// `/book/<organisation>/<venue>/<token>` opens one booking: the face's booking screen draws it
// instead of the form when the host binds `guestLink`. The page reads the booking through one
// narrow endpoint keyed by the token in its path (`GET /api/booking/link/<token>`), and its Cancel
// is `POST` to the same path, behind Turnstile. The token travels in the path only, never in a
// query string; the query names the organisation and the venue, as the night endpoint's does.
// An unknown, malformed or expired token is one answer (404, `link_unknown`): one plain page.

/** `GET /api/booking/link/<token>?organization=<tn_>&venue=<vn_>`: the venue the link is of. */
export const GuestLinkQuerySchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
})

/** What the link shows of its booking: nothing about anyone else, no phone, no note, no id. */
export const GuestLinkBookingSchema = z.strictObject({
  night: DaySchema,
  /** The hour it starts, on the venue's clock. */
  time: z.string().regex(/^\d{2}:\d{2}$/),
  partySize: z
    .int()
    .min(1)
    .max(BOOKING_LIMITS.partySize * 10)
    .nullable(),
  /** The spots it holds, by the plan's names; none before the club gives it any. */
  spots: z.array(z.string().min(1).max(80)).max(50),
  state: z.enum(GUEST_BOOKING_STATES),
  /** True while its night is still to come and it is asked for or booked. */
  canCancel: z.boolean(),
  /** True once its night has started (the venue's service day): a change is a call to the club. */
  nightStarted: z.boolean(),
  /**
   * The prepayment the club asks while it reads "Prepayment pending" (#583): its amount, whether
   * the guest may pay it here now, and whether the venue can email its receipt (#668: the pay step
   * offers the tick, as the booking page does); null where none is asked or the card holds it.
   */
  prepayment: z
    .strictObject({
      amountMinor: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
      currency: z.enum(CURRENCIES),
      canPay: z.boolean(),
      receiptEmail: z.boolean(),
    })
    .nullable(),
  /**
   * Set only when the prepayment ended because the venue's payment account removed Restro (D213), or
   * was closed with no answer (D214), or was charged after such an ending (#1290), as
   * `BOOKING_PREPAYMENT_STATES` names the three: the page says so in the club's stead, and asks for
   * nothing.
   */
  prepaymentEnded: z.enum(['not_charged', 'checking', 'charged']).optional(),
  /**
   * Set only while card payments are stopped at the venue (#1290): how the prepayment stands until
   * they work again, and its amount.
   */
  prepaymentStopped: z
    .strictObject({
      state: z.enum(PREPAYMENT_STOPS),
      amountMinor: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
      currency: z.enum(CURRENCIES),
    })
    .optional(),
  /** Set only once all of what the prepayment took is refunded (#1388): what it had taken. */
  prepaymentRefunded: z
    .strictObject({
      amountMinor: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
      currency: z.enum(CURRENCIES),
    })
    .optional(),
})

export type GuestLinkBooking = z.output<typeof GuestLinkBookingSchema>

/** `POST /api/booking/link/<token>`: the venue, the page's action id and Turnstile's token. */
export const GuestCancelRequestSchema = z.strictObject({
  organization: idSchema('tn'),
  venue: idSchema('vn'),
  actionId: z.uuid(),
  humanToken: z.string().min(1).max(HUMAN_TOKEN_MAX).optional(),
})

export type GuestCancelRequest = z.output<typeof GuestCancelRequestSchema>

/**
 * `POST /api/booking/link/<token>/pay` (#583): the Cancel's body, and whether the guest ticked
 * "Email me the receipt" where the pay step offers it (#668); false for none. A page published
 * before #668 sends none.
 */
export const GuestPayRequestSchema = GuestCancelRequestSchema.extend({
  receiptByEmail: z.boolean().default(false),
})

export type GuestPayRequest = z.output<typeof GuestPayRequestSchema>

/** Why the link could not do what was asked, as the page words it. */
export const GUEST_LINK_REFUSALS = [
  'night_started',
  'link_unknown',
  'human_check',
  'rate_limited',
  'invalid_request',
  /** The body was past the route's cap (413), as ordering names it; worded as `invalid_request`. */
  'too_large',
  'unavailable',
] as const

export type GuestLinkRefusal = (typeof GUEST_LINK_REFUSALS)[number]

/** The Cancel's answer: the booking as it stands now, or why not. */
export const GuestCancelReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), booking: GuestLinkBookingSchema }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(GUEST_LINK_REFUSALS) }),
])

export type GuestCancelReply = z.output<typeof GuestCancelReplySchema>

/**
 * The pay step's answer (#583): the payment handle of the prepayment the page now follows, as a
 * booking request's answer gives it (the page's own secret for its card form), or why not.
 */
export const GuestPayReplySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    prepayment: z.strictObject({ handle: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
  }),
  z.strictObject({ ok: z.literal(false), refusal: z.enum(GUEST_LINK_REFUSALS) }),
])

export type GuestPayReply = z.output<typeof GuestPayReplySchema>

/** The amount a guest's link asks (#583), as the page writes money in the guest's language. */
export function guestLinkPrepaymentAmount(
  prepayment: Pick<NonNullable<GuestLinkBooking['prepayment']>, 'amountMinor' | 'currency'>,
  locale: Locale,
): string {
  return formatMoney(prepayment.amountMinor, prepayment.currency, locale)
}

/** A refusal code from the command, as the link's words know it; anything else is `unavailable`. */
export function guestLinkRefusalOf(code: string): GuestLinkRefusal {
  return (GUEST_LINK_REFUSALS as readonly string[]).includes(code)
    ? (code as GuestLinkRefusal)
    : 'unavailable'
}

/**
 * Where the link's page stands: reading the booking, showing it, the one plain page for a link
 * that opens nothing, or a read that failed (the page offers to try again).
 */
export type GuestLinkStage = 'loading' | 'shown' | 'gone' | 'failed'

/** What the host binds for a guest's own link: the booking and the one thing it can ask (D72). */
export interface GuestLinkBinding {
  readonly stage: GuestLinkStage
  /** The booking as the server last said it; null unless `shown`. */
  readonly booking: GuestLinkBooking | null
  /** True while the Cancel is on its way. */
  readonly cancelling: boolean
  /** The last Cancel's refusal, or null. */
  readonly refusal: GuestLinkRefusal | null
  /** Calls the booking off. The page shows it cancelled only once the server says so. */
  readonly cancel: () => void
  /** Reads the booking again after a failed read. */
  readonly retry: () => void
  /**
   * Starts paying the prepayment the club asks (#583): the host opens the booking page's own card
   * form once the server has made the payment. `receiptByEmail`: the guest ticked "Email me the
   * receipt", where the pay step offers it (#668). Absent where the host offers no pay step.
   */
  readonly pay?: (receiptByEmail: boolean) => void
  /** True while the pay step is on its way. */
  readonly paying?: boolean
  /** The last pay step did not start. */
  readonly payFailed?: boolean
}

/** What a face's booking screen receives from its host. */
export interface BookingHostProps {
  /** The venue's menu, for its Style (theme and design): the page looks like the menu. */
  readonly view: ViewModel
  readonly booking: BookingView
  /** Unbound (an admin's preview): the form is drawn and cannot be sent. */
  readonly binding?: BookingBinding
  /** Where `/a/…` image paths live. */
  readonly assetBase?: string
  /** Font family name → self-hosted font stack. */
  readonly fontStacks?: Readonly<Record<string, string>>
  /** Forced colour scheme; `auto` follows the guest's screen. */
  readonly scheme?: 'auto' | 'light' | 'dark'
  /** Set: the page is a guest's own link (#579), and draws that booking instead of the form. */
  readonly guestLink?: GuestLinkBinding
  /**
   * The venue's public code and its own privacy notice, for the legal links at the foot (#1136).
   * Absent (an admin's preview, a test): Restro's two links only, naming no venue.
   */
  readonly legal?: VenueLegal
}

/** The words of the booking page for a locale. */
export function bookingStringsFor(locale: Locale): BookingStrings {
  return stringsFor(locale).booking
}

/**
 * What a booking's prepayment reads while card payments are stopped (#1290). It never says that
 * nothing was or will be charged: the prepayment waits, and is taken once they work again (D214).
 * Null only for a held amount nobody told the page.
 */
export function prepaymentStopText(
  stopped: PrepaymentStop,
  amount: string | null,
  words: BookingStrings,
): string | null {
  switch (stopped) {
    case 'paused':
      return words.prepayment.stopped.paused
    case 'held':
      return amount === null ? null : words.prepayment.stopped.held(amount)
    case 'checking':
      return words.prepayment.stopped.checking
  }
}

/** Why a night cannot be booked, in words that name another way; null for an open night. */
export function bookingNightText(answer: BookingNightAnswer, words: BookingStrings): string | null {
  switch (answer) {
    case 'open':
      return null
    case 'closed_date':
      return words.refusals.closed_night
    case 'past':
      return words.refusals.night_passed
    case 'outside_hours':
      return words.refusals.outside_hours
    case 'too_far':
      return words.refusals.too_far
    case 'booking_off':
      return words.refusals.booking_off
  }
}
