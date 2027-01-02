// The guest's own link to his booking (#579; spec #322 stories 8 and 34): one narrow endpoint keyed
// by the token in its path.
//
//   GET  /api/booking/link/<token>?organization=<tn_>&venue=<vn_>
//        that one booking: its night, hour, party, spots and state, and whether it can still be
//        called off. Nothing about any other booking, no phone, no note, no id.
//   POST /api/booking/link/<token>
//        its Cancel, behind Turnstile: core's `cancelGuestBooking`, the guest command
//        `reservation.guest_cancel` through `applyService`, with the cancellation's email queued in
//        the same transaction (#592).
//   POST /api/booking/link/<token>/pay
//        the pay step of a booking whose prepayment reads "Prepayment pending" (#583), behind
//        Turnstile: core's `payGuestBooking`, the guest command `reservation.guest_pay`, with the
//        prepayment's first step queued in the same transaction. The answer is the payment handle
//        the page then follows as the booking page does (`/api/booking/payment`).
//
// The token travels in the path only, never in a query string, and is never logged: the logs name
// the event and the venue. An unknown, a malformed and an expired token get the same answer, 404
// with `link_unknown`, after the same work (the token is hashed and looked up whatever it is), so
// nobody can tell which it was. Every answer is `no-store` with no referrer.
//
// The limit (#975): how many times a network may ask in 10 minutes before it waits 15 is at the
// constant below, with the arithmetic behind it, over the volume limiter's window and block
// (`guard/network-volume.ts`). A network is one address, and a venue's wi-fi or a mobile carrier's
// NAT is one address for everybody behind it, so that budget is sized for a crowd and never for one
// phone. A token is 256 bits, so the limit is against load, not guessing. The logic sits here, apart
// from the route file, so tests can call it with their own pool.

import { JOB_NAMES, prepaymentsAllowed } from '@restro/core'
import {
  type GuestLinkBooking as CoreGuestLinkBooking,
  cancelGuestBooking,
  guestEmailJobOf,
  type HumanCheck,
  MAX_GUEST_LINK_TOKEN_LENGTH,
  payGuestBooking,
  readGuestBooking,
  type ServiceOptions,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'
import {
  BOOKING_API_MAX_BYTES,
  type GuestCancelReply,
  GuestCancelReplySchema,
  GuestCancelRequestSchema,
  type GuestLinkBooking,
  GuestLinkBookingSchema,
  GuestLinkQuerySchema,
  type GuestLinkRefusal,
  type GuestPayReply,
  GuestPayReplySchema,
  GuestPayRequestSchema,
  guestLinkRefusalOf,
} from '@restro/shell'

import { clientAddressFrom, serverEnv } from './env'
import { clientNetwork } from './guard/bad-codes'
import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from './guard/network-volume'
import { readCapped } from './guest-api'
import { knowsLateCharge, knowsRefunds, knowsStops } from './guest-stops'
import { enqueueJobIn, enqueuePaymentStepsIn } from './jobs'
import { logError, logInfo } from './log'
import { turnstileCheck } from './turnstile'

/** What the handlers need; tests pass their own. */
export interface BookingLinkApiDeps {
  readonly pool: DbPool
  readonly humanCheck: HumanCheck
  /** GUEST_LINK_KEY: a token must be this key's for its booking. Without it no link opens. */
  readonly guestLinkKey: string | undefined
  readonly now?: () => Date
  readonly limiter?: VolumeLimiter
  /** Queues the cancellation's email in the command's transaction; tests pass their own. */
  readonly queueJobs?: ServiceOptions['queueJobs']
  /** Whether the platform lets prepayments run here (`prepaymentsAllowed`, #583). */
  readonly prepaymentsAllowed?: boolean
}

const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS })
}

function refusal(code: GuestLinkRefusal, status: number): Response {
  return json(
    GuestCancelReplySchema.parse({ ok: false, refusal: code } satisfies GuestCancelReply),
    status,
  )
}

/** The one answer for a link that opens nothing, whatever the reason. */
function gone(): Response {
  return refusal('link_unknown', 404)
}

/**
 * How many times one **network** may ask about links in the window before it waits (#975). A
 * network is the client's address, so a venue's wi-fi is one bucket for the whole room and so is a
 * mobile carrier's NAT: this is sized for a crowd, never for one phone.
 *
 * The ceiling is the booking endpoints' own (`booking-api.ts`): 200 guests behind one address
 * acting in a 10-minute window. 200 x 3 opens (from the confirmation email, a re-open, a refresh)
 * = 600, **doubled**, because the two-bucket sliding window reads traffic bunched across a window's
 * edge at up to twice its real rate (`guard/network-volume.ts`). The window, the block and how many
 * networks are remembered are `VOLUME_WINDOW`.
 *
 * A bigger budget is not a bigger guessing budget: a token is 256 bits, as the head of this file
 * says, and every token that opens nothing costs the same work and gets the same answer. It is
 * exported so that `booking-limits.test.ts` drives the figure that actually runs.
 */
export const LINK_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 1_200 }

/** The process's limiter (one web instance at pilot scale), bounded as `VOLUME_WINDOW` says. */
export const bookingLinks = new VolumeLimiter(LINK_LIMITS)

/**
 * True when the network may go on; counts this ask. The venue is logged on the block, so a room
 * that has gone dark can be found — which is what the head of this file says the logs do. It is the
 * venue's own id and nothing of any guest's: not the token, not the client's address, no email.
 */
function allowed(limiter: VolumeLimiter, request: Request, venueId: string): boolean {
  const network = clientNetwork(request.headers, clientAddressFrom())
  const { verdict, blockedNow } = limiter.record(network)
  if (blockedNow) logInfo('booking_link_limit_reached', { venueId })
  return verdict.kind !== 'blocked'
}

/**
 * The token as the path gave it, capped: anything longer is cut before it is hashed, so a huge
 * path costs no more than a real token and still finds nothing.
 */
function tokenOf(segment: string): string {
  return segment.slice(0, MAX_GUEST_LINK_TOKEN_LENGTH)
}

/** The booking as the wire carries it: the fields of the contract and nothing else. */
function wireOf(request: Request, booking: CoreGuestLinkBooking): GuestLinkBooking {
  return GuestLinkBookingSchema.parse({
    night: booking.night,
    time: booking.time,
    partySize: booking.partySize,
    spots: booking.spots,
    state: booking.state,
    canCancel: booking.canCancel,
    nightStarted: booking.nightStarted,
    prepayment: booking.prepayment,
    // A page too old for `charged` reads nothing of the prepayment: no untrue line and no pay step.
    prepaymentEnded:
      booking.prepaymentEnded === 'charged' && !knowsLateCharge(request)
        ? undefined
        : booking.prepaymentEnded,
    prepaymentStopped: knowsStops(request) ? booking.prepaymentStopped : undefined,
    prepaymentRefunded: knowsRefunds(request) ? booking.prepaymentRefunded : undefined,
  } satisfies Record<keyof GuestLinkBooking, unknown>)
}

/** `GET /api/booking/link/<token>`. */
export async function handleGuestLinkRead(
  request: Request,
  token: string,
  deps: BookingLinkApiDeps,
): Promise<Response> {
  const url = new URL(request.url)
  const parsed = GuestLinkQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return gone()
  if (!allowed(deps.limiter ?? bookingLinks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  try {
    const booking = await readGuestBooking(deps.pool, {
      tenantId: parsed.data.organization,
      venueId: parsed.data.venue,
      token: tokenOf(token),
      guestLinkKey: deps.guestLinkKey,
      now: deps.now?.() ?? new Date(),
      prepaymentsAllowed: deps.prepaymentsAllowed === true,
    })
    if (booking === null) return gone()
    return json(wireOf(request, booking))
  } catch (error) {
    logError('booking_link_read_failed', error)
    return refusal('unavailable', 500)
  }
}

/** `POST /api/booking/link/<token>`. */
export async function handleGuestLinkCancel(
  request: Request,
  token: string,
  deps: BookingLinkApiDeps,
): Promise<Response> {
  const body = await readCapped(request, BOOKING_API_MAX_BYTES)
  if (!body.ok) return refusal('too_large', 413)
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return refusal('invalid_request', 400)
  }
  const parsed = GuestCancelRequestSchema.safeParse(raw)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.limiter ?? bookingLinks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  const now = deps.now?.() ?? new Date()
  try {
    const result = await cancelGuestBooking(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      token: tokenOf(token),
      guestLinkKey: deps.guestLinkKey,
      actionId: form.actionId,
      ...(form.humanToken === undefined ? {} : { humanToken: form.humanToken }),
      humanCheck: deps.humanCheck,
      onGuard: (kind) => logInfo('booking_link_guard', { guard: kind, venueId: form.venue }),
      queueJobs: deps.queueJobs ?? queueCancelEmail(form),
      now,
    })
    if (result.status !== 'accepted') {
      const code = guestLinkRefusalOf(result.code)
      if (code === 'link_unknown') return gone()
      if (code === 'unavailable') {
        logInfo('booking_link_refused', { venueId: form.venue, code: result.code })
      }
      return refusal(code, code === 'human_check' ? 403 : 409)
    }
    logInfo('booking_cancelled_by_guest', { venueId: form.venue })
    // The booking as it stands now, read again: what the page shows is what the server holds.
    const booking = await readGuestBooking(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      token: tokenOf(token),
      guestLinkKey: deps.guestLinkKey,
      now,
      prepaymentsAllowed: deps.prepaymentsAllowed === true,
    })
    if (booking === null) return gone()
    return json(
      GuestCancelReplySchema.parse({
        ok: true,
        booking: wireOf(request, booking),
      } satisfies GuestCancelReply),
    )
  } catch (error) {
    logError('booking_link_cancel_failed', error)
    return refusal('unavailable', 500)
  }
}

/** The pay step's refusal, in the pay step's own reply shape. */
function payRefusal(code: GuestLinkRefusal, status: number): Response {
  return json(
    GuestPayReplySchema.parse({ ok: false, refusal: code } satisfies GuestPayReply),
    status,
  )
}

/** `POST /api/booking/link/<token>/pay`. */
export async function handleGuestLinkPay(
  request: Request,
  token: string,
  deps: BookingLinkApiDeps,
): Promise<Response> {
  const body = await readCapped(request, BOOKING_API_MAX_BYTES)
  if (!body.ok) return payRefusal('too_large', 413)
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return payRefusal('invalid_request', 400)
  }
  // The Cancel's body (the venue, the page's action id and Turnstile's token), and the guest's
  // "Email me the receipt" tick (#668).
  const parsed = GuestPayRequestSchema.safeParse(raw)
  if (!parsed.success) return payRefusal('invalid_request', 400)
  if (!allowed(deps.limiter ?? bookingLinks, request, parsed.data.venue))
    return payRefusal('rate_limited', 429)
  const form = parsed.data
  try {
    const result = await payGuestBooking(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      token: tokenOf(token),
      guestLinkKey: deps.guestLinkKey,
      actionId: form.actionId,
      ...(form.humanToken === undefined ? {} : { humanToken: form.humanToken }),
      humanCheck: deps.humanCheck,
      onGuard: (kind) => logInfo('booking_link_guard', { guard: kind, venueId: form.venue }),
      queueJobs: deps.queueJobs ?? queuePaymentSteps,
      prepaymentsAllowed: deps.prepaymentsAllowed === true,
      receiptByEmail: form.receiptByEmail,
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status !== 'accepted' || result.prepaymentHandle === undefined) {
      const code = result.status === 'accepted' ? 'unavailable' : guestLinkRefusalOf(result.code)
      if (code === 'link_unknown') return payRefusal('link_unknown', 404)
      if (code === 'unavailable') {
        logInfo('booking_link_pay_refused', {
          venueId: form.venue,
          code: result.status === 'accepted' ? 'no_handle' : result.code,
        })
      }
      return payRefusal(code, code === 'human_check' ? 403 : 409)
    }
    logInfo('booking_link_pay_started', { venueId: form.venue })
    return json(
      GuestPayReplySchema.parse({
        ok: true,
        prepayment: { handle: result.prepaymentHandle },
      } satisfies GuestPayReply),
    )
  } catch (error) {
    logError('booking_link_pay_failed', error)
    return payRefusal('unavailable', 500)
  }
}

/** The pay step's prepayment: the worker makes its hold, queued in the command's transaction. */
const queuePaymentSteps: NonNullable<ServiceOptions['queueJobs']> = async (
  _result,
  queue,
  owed,
) => {
  await enqueuePaymentStepsIn(queue, owed)
}

/** The cancellation's guest email, queued in the command's own transaction (#592). */
function queueCancelEmail(scope: {
  readonly organization: string
  readonly venue: string
}): NonNullable<ServiceOptions['queueJobs']> {
  return async (result, queue, owed) => {
    const job = guestEmailJobOf(result, { tenantId: scope.organization, venueId: scope.venue })
    if (job !== null) await enqueueJobIn(queue, JOB_NAMES.guestEmail, job)
    // The guest's cancel lets the booking's prepayment go (#582).
    await enqueuePaymentStepsIn(queue, owed)
  }
}

/** The handlers' dependencies in the app: its pool and Turnstile. */
export function bookingLinkApiDeps(pool: DbPool): BookingLinkApiDeps {
  const env = serverEnv()
  return {
    pool,
    humanCheck: turnstileCheck(env.TURNSTILE_SECRET_KEY),
    guestLinkKey: env.GUEST_LINK_KEY,
    prepaymentsAllowed: prepaymentsAllowed(process.env),
  }
}
