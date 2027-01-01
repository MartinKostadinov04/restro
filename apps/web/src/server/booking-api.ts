// The booking page's two endpoints (#577; spec #322 stories 1–9, 32, 33):
//
//   GET  /api/booking/night?organization=<tn_>&venue=<vn_>&night=<YYYY-MM-DD>
//        the one narrow answer: can this night be booked, and if not, why. Where guests pick
//        their own spot (#580), also free or taken per spot of the plans; nothing else (story 32).
//   POST /api/booking
//        a guest's request for a night, behind Turnstile (D127 §5.1, story 33): core's
//        `requestBooking`, the guest command `reservation.request` through `applyService`. With
//        an Area or spots (#580); a booking that confirmed itself queues its confirmed email in
//        the command's own transaction (#592), and answers `confirmed`. Where the venue asks for a
//        prepayment (#582) and the platform's gate is open, the answer carries the card form's
//        handle, and the prepayment's first step is queued with the request: Turnstile here is the
//        pay step's check too.
//   GET  /api/booking/payment?organization=<tn_>&venue=<vn_>   (handle in X-Restro-Payment)
//   POST /api/booking/payment?organization=<tn_>&venue=<vn_>   (the guest is back from the form)
//        how the request's prepayment stands, and the card form's values while the guest is at it
//        (#582). Nothing reaches a payment provider from here: the worker makes every call.
//
// The page knows the organisation and the venue from the published organisation index (rule 4);
// row-level security confines every read and the write to that organisation, so a venue of another
// one is simply unknown. Both answers are `no-store`. Nothing about the guest (the name, the phone,
// the email, the note, the address) is logged: only the event and the venue.
//
// The limits (#975): what a network may send, ask about and poll in 10 minutes before it waits 15
// is at the constants below, each with the arithmetic behind it, over the volume limiter's window
// and block (`guard/network-volume.ts`). A network is one address, and a venue's wi-fi or a mobile
// carrier's NAT is one address for everybody behind it, so every budget there is sized for a crowd
// and never for one phone. The handle is 128 random bits, so the prepayment limit is against load,
// not guessing. Turnstile is the real gate on the write.
//
// The logic sits here, apart from the route files, so tests can call it with their own pool.

import { JOB_NAMES, type JobPayload, type ProducedJobName, prepaymentsAllowed } from '@restro/core'
import {
  guestEmailJobOf,
  type HumanCheck,
  type QueueExecutor,
  type QueuePayment,
  readBookingNight,
  readBookingPrepayment,
  readBookingSpots,
  requestBooking,
  type ServiceOptions,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'
import {
  amountChangeOf,
  BOOKING_API_MAX_BYTES,
  BookingNightQuerySchema,
  type BookingNightReply,
  BookingNightReplySchema,
  BookingPaymentQuerySchema,
  type BookingPaymentReply,
  BookingPaymentReplySchema,
  type BookingRefusal,
  type BookingReply,
  BookingReplySchema,
  BookingRequestSchema,
  bookingRefusalOf,
} from '@restro/shell'

import { clientAddressFrom, serverEnv } from './env'
import { clientNetwork } from './guard/bad-codes'
import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from './guard/network-volume'
import { paymentHandleOf, queuePaymentStep, readCapped } from './guest-api'
import { readableBy } from './guest-stops'
import { enqueueJobIn } from './jobs'
import { logError, logInfo } from './log'
import { turnstileCheck } from './turnstile'

/** What the handlers need; tests pass their own. */
export interface BookingApiDeps {
  readonly pool: DbPool
  readonly humanCheck: HumanCheck
  readonly now?: () => Date
  readonly requests?: VolumeLimiter
  readonly nights?: VolumeLimiter
  readonly payments?: VolumeLimiter
  /** The key the guest's own link is made with (#579); without it a request gets no link. */
  readonly guestLinkKey?: string
  /** Queues the request's email in the command's transaction (#579); tests pass their own. */
  readonly queueJobs?: ServiceOptions['queueJobs']
  /**
   * The platform's prepayment gate (`prepaymentsAllowed`, #582): closed, a request asks for none.
   * Read from the environment by `bookingApiDeps`; tests pass their own.
   */
  readonly prepaymentsAllowed?: boolean
  /** Queues a prepayment's next step from its poll (`payment-prepare`, `payment-check`). */
  readonly queuePayment?: QueuePayment
  /** Queues a job in the command's transaction (`enqueueJobIn`); tests pass their own. */
  readonly enqueueIn?: <N extends ProducedJobName>(
    queue: QueueExecutor,
    name: N,
    data: JobPayload<N>,
  ) => Promise<string | null>
}

const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS })
}

function refusal(code: BookingRefusal, status: number): Response {
  return json(BookingReplySchema.parse({ ok: false, refusal: code } satisfies BookingReply), status)
}

/**
 * How many booking requests one **network** may send in the window before it waits (#975). A
 * network is the client's address, so a venue's wi-fi is one bucket for the whole room and so is a
 * mobile carrier's NAT: these are sized for a crowd, never for one phone.
 *
 * The ceiling all three are set against is **200 guests behind one address acting in a 10-minute
 * window** — reservations opening for a big night. That is well above anything pilot scale
 * produces, and high on purpose: crossing a budget refuses the whole address for fifteen minutes,
 * and a refused booking costs the venue money. Each figure is then **doubled**, because the
 * two-bucket sliding window reads traffic bunched across a window's edge at up to twice its real
 * rate, and the budgets are what pays for that (`guard/network-volume.ts`).
 *   - **requests:** 200 guests x 3 sends (the request, a correction, a resubmit after a refusal)
 *     = 600, doubled;
 *   - **nights:** 200 x 10 nights looked at while choosing a date = 2,000, doubled;
 *   - **prepayment polls:** 50 of the 200 reach a card step, and each polls every 2 seconds
 *     (`PREPAYMENT_POLL_MS`, `src/guest/booking-page.tsx`) for up to 2 minutes = 60 polls, so
 *     50 x 60 = 3,000, doubled.
 *
 * The window, the block and how many networks are remembered are `VOLUME_WINDOW`. All three are
 * exported so that `booking-limits.test.ts` drives the figures that actually run.
 */
export const REQUEST_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 1_200 }
/** How many nights a network may ask about in the window before it waits; see above. */
export const NIGHT_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 4_000 }
/** How many times a network may ask how a prepayment stands in the window; see above. */
export const PAYMENT_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 6_000 }

/** The process's limiters (one web instance at pilot scale), bounded as `VOLUME_WINDOW` says. */
export const bookingRequests = new VolumeLimiter(REQUEST_LIMITS)
export const bookingNights = new VolumeLimiter(NIGHT_LIMITS)
export const bookingPayments = new VolumeLimiter(PAYMENT_LIMITS)

/**
 * True when the network may go on; counts this ask. The venue is logged on the block, so a room
 * that has gone dark can be found: it is the venue's own id, and nothing of any guest's — the
 * client's address is not logged here or anywhere, and no guest's email ever reaches a log.
 */
function allowed(limiter: VolumeLimiter, request: Request, venueId: string): boolean {
  const network = clientNetwork(request.headers, clientAddressFrom())
  const { verdict, blockedNow } = limiter.record(network)
  if (blockedNow) logInfo('booking_limit_reached', { venueId })
  return verdict.kind !== 'blocked'
}

/** `GET /api/booking/night`. */
export async function handleBookingNight(
  request: Request,
  deps: BookingApiDeps,
): Promise<Response> {
  const url = new URL(request.url)
  const parsed = BookingNightQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return json({ code: 'invalid_request' }, 400)
  if (!allowed(deps.nights ?? bookingNights, request, parsed.data.venue))
    return json({ code: 'rate_limited' }, 429)
  const { organization, venue, night } = parsed.data
  try {
    const now = deps.now?.() ?? new Date()
    const answer = await readBookingNight(deps.pool, organization, venue, night, now)
    if (answer === null) return json({ code: 'unknown_venue' }, 404)
    // Free or taken per spot, only for an open night of a venue whose guests pick their spot.
    const spots =
      answer === 'open' ? await readBookingSpots(deps.pool, organization, venue, night, now) : null
    return json(
      BookingNightReplySchema.parse({
        night,
        answer,
        ...(spots === null ? {} : { spots }),
      } satisfies BookingNightReply),
    )
  } catch (error) {
    logError('booking_night_failed', error)
    return json({ code: 'failed' }, 500)
  }
}

/** `POST /api/booking`. */
export async function handleBookingRequest(
  request: Request,
  deps: BookingApiDeps,
): Promise<Response> {
  const body = await readCapped(request, BOOKING_API_MAX_BYTES)
  if (!body.ok) return refusal('too_large', 413)
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return refusal('invalid_request', 400)
  }
  const parsed = BookingRequestSchema.safeParse(raw)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.requests ?? bookingRequests, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  try {
    const result = await requestBooking(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      actionId: form.actionId,
      serviceDate: form.night,
      partySize: form.partySize,
      guestName: form.name,
      phone: form.phone,
      email: form.email,
      note: form.note,
      areaId: form.areaId,
      spotIds: form.spotIds,
      receiptByEmail: form.receiptByEmail,
      // What the form showed: compared with what would be asked and never charged (D222 point 6).
      seenPrepaymentMinor: form.seenPrepaymentMinor,
      ...(form.humanToken === undefined ? {} : { humanToken: form.humanToken }),
      humanCheck: deps.humanCheck,
      onGuard: (kind) => logInfo('booking_guard', { guard: kind, venueId: form.venue }),
      ...(deps.now === undefined ? {} : { now: deps.now() }),
      ...(deps.guestLinkKey === undefined ? {} : { guestLinkKey: deps.guestLinkKey }),
      queueJobs: deps.queueJobs ?? queueRequestEmails(form, deps.enqueueIn ?? enqueueJobIn),
      prepaymentsAllowed: deps.prepaymentsAllowed === true,
    })
    if (result.status === 'accepted') {
      const confirmed = result.details.status === 'reserved'
      logInfo('booking_requested', {
        venueId: form.venue,
        status: confirmed ? 'reserved' : 'requested',
        prepayment: result.prepaymentHandle === undefined ? 'none' : 'asked',
      })
      return json(
        BookingReplySchema.parse({
          ok: true,
          ...(confirmed ? { confirmed: true } : {}),
          ...(result.prepaymentHandle === undefined
            ? {}
            : { prepayment: { handle: result.prepaymentHandle } }),
        } satisfies BookingReply),
      )
    }
    const change = amountChangeOf(result.code, result.details)
    if (change !== null) {
      // Nothing was booked: the page asks with both amounts and sends again once confirmed.
      return json(
        BookingReplySchema.parse({
          ok: false,
          refusal: 'price_changed',
          change,
        } satisfies BookingReply),
        409,
      )
    }
    const code = bookingRefusalOf(result.code)
    if (code === 'unavailable')
      logInfo('booking_refused', { venueId: form.venue, code: result.code })
    return refusal(code, code === 'human_check' ? 403 : 409)
  } catch (error) {
    logError('booking_request_failed', error)
    return refusal('unavailable', 500)
  }
}

/**
 * The request's email, queued in the command's own transaction (#592): a request is never saved
 * without it. "We got your request" (#579) rides in the answer's details; a booking that confirmed
 * itself (#580) owes its confirmed email instead, beyond the answer. Both carry the guest's link.
 */
function queueRequestEmails(
  scope: { readonly organization: string; readonly venue: string },
  enqueueIn: NonNullable<BookingApiDeps['enqueueIn']>,
): NonNullable<ServiceOptions['queueJobs']> {
  return async (result, queue, owed) => {
    const job = guestEmailJobOf(result, { tenantId: scope.organization, venueId: scope.venue })
    if (job !== null) await enqueueIn(queue, JOB_NAMES.guestEmail, job)
    for (const email of owed.guestEmails) await enqueueIn(queue, JOB_NAMES.guestEmail, email)
    // The prepayment the request asked (#582): the worker makes its hold.
    for (const step of owed.paymentSteps) await enqueueIn(queue, JOB_NAMES.paymentPrepare, step)
  }
}

/**
 * `GET /api/booking/payment` (and `POST`, `returned`: the guest is back from the card form): the
 * request's prepayment by the page's handle (#582). An unknown handle, or none, is one answer
 * (404): nothing says whether another prepayment exists. A step that cannot be queued is logged,
 * and the page's next poll queues it again.
 */
export async function handleBookingPayment(
  request: Request,
  deps: BookingApiDeps,
  returned = false,
): Promise<Response> {
  const url = new URL(request.url)
  const parsed = BookingPaymentQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return json({ code: 'invalid_request' }, 400)
  if (!allowed(deps.payments ?? bookingPayments, request, parsed.data.venue)) {
    return json({ code: 'rate_limited' }, 429)
  }
  const handle = paymentHandleOf(request)
  if (handle === undefined) return json({ code: 'unknown_payment' }, 404)
  const queue = deps.queuePayment
  try {
    const read = await readBookingPrepayment(deps.pool, {
      tenantId: parsed.data.organization,
      venueId: parsed.data.venue,
      handle,
      returned,
      ...(queue === undefined
        ? {}
        : {
            queuePayment: async (target, job) => {
              await Promise.resolve(queue(target, job)).catch((error: unknown) =>
                logError('booking_payment_not_queued', error),
              )
            },
          }),
    })
    if (read === null) return json({ code: 'unknown_payment' }, 404)
    const reply = readableBy(request, read)
    return json(BookingPaymentReplySchema.parse(reply satisfies BookingPaymentReply))
  } catch (error) {
    logError('booking_payment_failed', error)
    return json({ code: 'failed' }, 500)
  }
}

/** The handlers' dependencies in the app: its pool, Turnstile and the guest link's key. */
export function bookingApiDeps(pool: DbPool): BookingApiDeps {
  const env = serverEnv()
  return {
    pool,
    humanCheck: turnstileCheck(env.TURNSTILE_SECRET_KEY),
    ...(env.GUEST_LINK_KEY === undefined ? {} : { guestLinkKey: env.GUEST_LINK_KEY }),
    prepaymentsAllowed: prepaymentsAllowed(process.env),
    queuePayment: queuePaymentStep,
  }
}
