// The guest's song endpoints (#524; D162, D165, D170, D182):
//
//   GET  /api/songs?organization=<tn_>&venue=<vn_>           what the venue takes, its one price, and his own requests
//   POST /api/songs/ask                                      one song and their optional name
//   POST /api/songs/support                                  a request somebody else asked for, at the venue's current price (D197)
//   POST /api/songs/withdraw                                 his own request, while it is still waiting
//   POST /api/songs/report                                   one reason against his own request, one tap (#530)
//   POST /api/songs/order-greeting                           a greeting of its own, with at most one song of theirs (D203)
//   GET  /api/songs/payment?organization=&venue=             (handle in X-Restro-Payment) how his hold stands
//   POST /api/songs/payment?organization=&venue=             (the guest is back from the card form)
//
// **No table, anywhere** (D170, row 1.8): the venue comes from the page's own address (as the
// booking page's does), and the guest is the server's own cookie (`guest-session.ts`), never a
// field of a request. The payment handle is the page's secret for its card form: it goes out in
// `X-Restro-Payment`, never in an address or a body, and only its hash is kept (D127 2.2).
//
// Nothing here calls a payment provider or the music service's quota except `rememberChosenSong`
// (the one writer of `songs`, D173), and only after the door is known to be open. The worker makes
// every hold. Every answer is `no-store`; nothing a guest typed is logged.

import { randomUUID } from 'node:crypto'
import { JOB_NAMES, PaymentJobSchema } from '@restro/core'
import {
  askForSong,
  orderGreeting,
  readGuestSongs,
  readSongPayment,
  reportSong,
  supportSong,
  withdrawSong,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'
import {
  amountChangeOf,
  type GuestSongRefusal,
  guestSongRefusalOf,
  SONG_API_MAX_BYTES,
  SongAskReplySchema,
  SongAskRequestSchema,
  SongOrderGreetingReplySchema,
  SongOrderGreetingRequestSchema,
  SongPaymentReplySchema,
  type SongReportRefusal,
  SongReportReplySchema,
  SongReportRequestSchema,
  SongSupportReplySchema,
  SongSupportRequestSchema,
  SongsStateSchema,
  SongVenueQuerySchema,
  SongWithdrawReplySchema,
  SongWithdrawRequestSchema,
  songReportRefusalOf,
} from '@restro/shell'

import { clientAddressFrom } from '../env'
import { clientNetwork } from '../guard/bad-codes'
import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from '../guard/network-volume'
import { paymentHandleOf, queuePaymentStep, readCapped } from '../guest-api'
import { songsFor } from '../guest-stops'
import { enqueueJobIn } from '../jobs'
import { logError, logInfo } from '../log'
import { rememberChosenSong } from './catalogue'
import { readSongSession, songSessionCookie, songSessionOf } from './guest-session'
import { queueSongQueueFileIn, type SongQueueFileScope } from './queue-file'

/** What the handlers need; tests pass their own. */
export interface SongsApiDeps {
  readonly pool: DbPool
  readonly now?: () => Date
  readonly asks?: VolumeLimiter
  readonly reads?: VolumeLimiter
  /** Queues a payment's next step from its poll; tests pass their own. */
  readonly queuePayment?: typeof queuePaymentStep
  /** The chosen song's own id, remembering it first; tests pass their own. */
  readonly chooseSong?: typeof rememberChosenSong
}

const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
} as const

function json(body: unknown, status = 200, cookie?: string): Response {
  const headers = new Headers(HEADERS)
  if (cookie !== undefined) headers.append('Set-Cookie', cookie)
  return Response.json(body, { status, headers })
}

function refusal(code: GuestSongRefusal, status: number, cookie?: string): Response {
  return json({ ok: false, refusal: code }, status, cookie)
}

/**
 * Why a command took nothing. A price that is not the one the page showed answers with both
 * amounts, for the guest to confirm (D222 point 6); every other code is one the screen words.
 */
function refused(
  result: { readonly code: string; readonly details: Readonly<Record<string, unknown>> },
  cookie: string,
): Response {
  const change = amountChangeOf(result.code, result.details)
  if (change !== null) return json({ ok: false, refusal: 'price_changed', change }, 409, cookie)
  return refusal(guestSongRefusalOf(result.code), 409, cookie)
}

/**
 * What one **network** may do in the window (#962). A network is the client's address, so a venue's
 * wi-fi is one bucket for the whole room and so is a mobile carrier's NAT: these are sized for the
 * room, never for a guest. What a single guest may ask for is D193's, and lives in the command.
 *
 * The ceiling they are set against is 600 guests behind one address, 300 of them acting in a
 * window and 150 holding a live request:
 *   - **writes:** 300 guests x 5 actions (the ask, a few second asks, rarely a withdrawal or a
 *     report) = 1,500, doubled for headroom;
 *   - **reads:** 150 live requests x 100 state polls (every 6 s, `STATE_POLL_MS`) = 15,000, plus 20
 *     card steps x 2 minutes x 30 payment polls (every 2 s, `PAYMENT_POLL_MS`) = 1,200, plus 600
 *     guests at a closed door x 20 state reads (every 30 s, `CLOSED_POLL_MS`) = 12,000, with
 *     headroom. The queue poll is not here: it reads the CDN file, not the app.
 *
 * Crossing either blocks the whole room for the block's length, so they are deliberately far above
 * a busy night. The window, the block and how many networks are remembered are `VOLUME_WINDOW`.
 * Both are exported so that `guest-limits.test.ts` drives the figures that actually run.
 */
export const SONG_ASK_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 3_000 }
/** How many reads (state and payment polls) a network may make in the window; see above. */
export const SONG_READ_LIMITS: VolumeLimits = { ...VOLUME_WINDOW, blockAfter: 40_000 }

export const songAsks = new VolumeLimiter(SONG_ASK_LIMITS)
export const songReads = new VolumeLimiter(SONG_READ_LIMITS)

/**
 * True when the network may go on; counts this action. The venue is logged on the block, so a room
 * that has gone dark can be found (it is the venue's own id, not anything of the guest's: his
 * address is not logged, here or anywhere).
 */
function allowed(limiter: VolumeLimiter, request: Request, venueId: string): boolean {
  const network = clientNetwork(request.headers, clientAddressFrom())
  const { verdict, blockedNow } = limiter.record(network)
  if (blockedNow) logInfo('songs_limit_reached', { venueId })
  return verdict.kind !== 'blocked'
}

/**
 * A write route's body: its JSON, or the refusal to answer with. Past `SONG_API_MAX_BYTES` it is
 * 413 `too_large` (`readCapped` alone decides that, declared or streamed); text that is not JSON
 * is 400 `invalid_request`. The two are told apart as the ordering routes tell them (#1083). JSON
 * the route's schema then rejects is a 400 `invalid_request` in the route itself, as it was.
 *
 * `too_large` is not one of the screen's `GuestSongRefusal` codes and has no words of its own: no
 * phone of ours sends such a body, and the page reads an answer its reply schema does not know as
 * a failed send.
 */
async function bodyOf(
  request: Request,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  const body = await readCapped(request, SONG_API_MAX_BYTES)
  if (!body.ok) return { ok: false, response: json({ ok: false, refusal: 'too_large' }, 413) }
  try {
    return { ok: true, value: JSON.parse(body.text) }
  } catch {
    return { ok: false, response: refusal('invalid_request', 400) }
  }
}

/**
 * What a command owes the worker, queued in the command's own transaction: its payment steps, and
 * the room's song queue file, which this ask, second ask or withdrawal has just moved (#525).
 *
 * **Asking for it too moves the queue** (#528): the file carries each request's `supporters` count,
 * which is what the queue is ordered by (D166), so a second ask that did not queue this job would
 * leave the whole room reading a stale list. The job is the file's only writer (rule 1, D122 §9)
 * and it rides in the accepted write's own transaction (the outbox of #592): the second ask counts
 * and the file is owed, or neither happened.
 */
function queueSteps(
  scope: SongQueueFileScope,
): NonNullable<Parameters<typeof askForSong>[1]['queueJobs']> {
  return async (_result, queue, owed) => {
    for (const step of owed.paymentSteps) {
      await enqueueJobIn(queue as never, JOB_NAMES.paymentPrepare, PaymentJobSchema.parse(step))
    }
    await queueSongQueueFileIn(queue, scope)
  }
}

/**
 * What a greeting order owes the worker: the first step of its hold, and nothing of the room's
 * queue file. That file carries songs alone — a request's own fields and its `supporters` count
 * (D166), no greeting of anybody's (rule 3, D203) — and a greeting order moves none of them: the
 * song it is read with keeps its block, its place and its count, so there is nothing for five
 * hundred phones to re-read.
 */
function holdSteps(): NonNullable<Parameters<typeof orderGreeting>[1]['queueJobs']> {
  return async (_result, queue, owed) => {
    for (const step of owed.paymentSteps) {
      await enqueueJobIn(queue as never, JOB_NAMES.paymentPrepare, PaymentJobSchema.parse(step))
    }
  }
}

/** `GET /api/songs`. */
export async function handleSongsState(request: Request, deps: SongsApiDeps): Promise<Response> {
  const parsed = SongVenueQuerySchema.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  )
  if (!parsed.success) return json({ code: 'invalid_request' }, 400)
  if (!allowed(deps.reads ?? songReads, request, parsed.data.venue))
    return json({ code: 'rate_limited' }, 429)
  const { organization, venue } = parsed.data
  try {
    const session = readSongSession(request, venue)
    const read = await readGuestSongs(deps.pool, {
      tenantId: organization,
      venueId: venue,
      sessionHash: session?.hash ?? null,
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (read === null) return json({ code: 'unknown_venue' }, 404)
    // A phone with no session gets one here, while the door is open and before it sends anything
    // (D165, issue 1422). Nothing is stored for it until it asks, and this answer is never cached.
    const cookie =
      session === null && read.door === 'open'
        ? songSessionCookie(request, venue, songSessionOf(request, venue).value)
        : undefined
    return json(songsFor(request, SongsStateSchema.parse(read)), 200, cookie)
  } catch (error) {
    logError('songs_state_failed', error)
    return json({ code: 'failed' }, 500)
  }
}

/** `POST /api/songs/ask`. */
export async function handleSongAsk(request: Request, deps: SongsApiDeps): Promise<Response> {
  const body = await bodyOf(request)
  if (!body.ok) return body.response
  const parsed = SongAskRequestSchema.safeParse(body.value)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.asks ?? songAsks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  try {
    // The door first: a closed door must never spend a call on the music service.
    const read = await readGuestSongs(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      sessionHash: null,
    })
    if (read === null || read.door !== 'open') return refusal('not_taking', 409)
    const chosen = await (deps.chooseSong ?? rememberChosenSong)(deps.pool, {
      providerRef: form.providerRef,
      jobId: `songs-choose-${randomUUID()}`,
    })
    if (!chosen.ok) return refusal('unknown_song', 409)

    const session = songSessionOf(request, form.venue)
    const cookie = songSessionCookie(request, form.venue, session.value)
    const result = await askForSong(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      actionId: form.actionId,
      sessionHash: session.hash,
      songId: chosen.songId,
      ...(form.guestName === undefined ? {} : { guestName: form.guestName }),
      // The address the payment provider sends its own confirmation of the payment to (D189 point
      // 1). The schema trimmed and checked it; an unreadable one was refused above with the step's
      // own `invalid_request`, so it is never dropped quietly and never stored unchecked.
      ...(form.receiptEmail === undefined ? {} : { receiptEmail: form.receiptEmail }),
      // The second door (D162, #992): the command checks the venue has opened it.
      ...(form.free === true ? { free: true } : {}),
      // What the button showed: compared with the venue's own price and never charged (D222).
      seenMinor: form.seenMinor,
      queueJobs: queueSteps({ tenantId: form.organization, venueId: form.venue }),
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status === 'accepted') {
      const id = result.details.songRequestId
      logInfo('song_asked', { venueId: form.venue, known: String(chosen.known) })
      return json(
        SongAskReplySchema.parse({
          ok: true,
          songRequestId: id,
          supported: result.details.supported === true,
          // The command says so only where the DJ already has the song (D200): nothing was taken
          // for it, and the screen offers a greeting in its place.
          withDj: result.details.withDj === true,
          payment: result.paymentHandle === undefined ? null : { handle: result.paymentHandle },
        }),
        200,
        cookie,
      )
    }
    return refused(result, cookie)
  } catch (error) {
    logError('song_ask_failed', error)
    return refusal('unavailable', 500)
  }
}

/**
 * `POST /api/songs/support` (#528): this guest adds their ask to a request somebody else asked for,
 * at the venue's same one price, as their own payment row on that request (D166, row 1.5). The
 * amount the page showed is only compared with that price (D222): there is no bidding.
 *
 * **Atomic, or no money at all.** The command alone decides: it takes the night's row and the
 * request's row, refuses a request that is finished or a second ask from the same guest, writes
 * their `song_supports` row and their payment row, and owes the worker the hold and the queue file
 * in the same transaction. Nothing here writes, publishes or calls a provider (rule 1, rule 7,
 * D127). The action id is the idempotency key: the same tap again answers with the `song_supports`
 * row it already made.
 */
export async function handleSongSupport(request: Request, deps: SongsApiDeps): Promise<Response> {
  const body = await bodyOf(request)
  if (!body.ok) return body.response
  const parsed = SongSupportRequestSchema.safeParse(body.value)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.asks ?? songAsks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  try {
    const session = songSessionOf(request, form.venue)
    const cookie = songSessionCookie(request, form.venue, session.value)
    const result = await supportSong(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      actionId: form.actionId,
      sessionHash: session.hash,
      songRequestId: form.songRequestId,
      seenMinor: form.seenMinor,
      ...(form.guestName === undefined ? {} : { guestName: form.guestName }),
      // As on the ask: checked by the schema, refused above if unreadable, left out if absent.
      ...(form.receiptEmail === undefined ? {} : { receiptEmail: form.receiptEmail }),
      queueJobs: queueSteps({ tenantId: form.organization, venueId: form.venue }),
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status === 'accepted') {
      logInfo('song_supported', { venueId: form.venue })
      return json(
        SongSupportReplySchema.parse({
          ok: true,
          songRequestId: form.songRequestId,
          payment: result.paymentHandle === undefined ? null : { handle: result.paymentHandle },
        }),
        200,
        cookie,
      )
    }
    return refused(result, cookie)
  } catch (error) {
    logError('song_support_failed', error)
    return refusal('unavailable', 500)
  }
}

/** `POST /api/songs/withdraw`. */
export async function handleSongWithdraw(request: Request, deps: SongsApiDeps): Promise<Response> {
  const body = await bodyOf(request)
  if (!body.ok) return body.response
  const parsed = SongWithdrawRequestSchema.safeParse(body.value)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.asks ?? songAsks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  const session = readSongSession(request, form.venue)
  // No cookie means nothing of his to take back: the same answer as a request that is not his.
  if (session === null) return refusal('request_settled', 409)
  try {
    const result = await withdrawSong(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      sessionHash: session.hash,
      songRequestId: form.songRequestId,
      queueJobs: queueSteps({ tenantId: form.organization, venueId: form.venue }),
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status === 'accepted') {
      return json(SongWithdrawReplySchema.parse({ ok: true }))
    }
    return refusal(guestSongRefusalOf(result.code), 409)
  } catch (error) {
    logError('song_withdraw_failed', error)
    return refusal('unavailable', 500)
  }
}

/**
 * `POST /api/songs/order-greeting` (D203): a greeting of its own — the words, and at most one of
 * the guest's own songs tonight to be read with. One route for every road a guest reaches it by,
 * the offer the tap's answer carried on a song the DJ already has included (D200).
 *
 * **The same door as every other guest write**: the body is parsed before anything else, the
 * network's own write budget is counted (`songAsks`, the limiter the ask, the second ask and the
 * withdrawal all share), and the guest is the server's own cookie and never a field of the request
 * (D165, D170).
 *
 * What a greeting costs is the command's own read of the venue's price when it runs (D197). The
 * amount the page showed is only compared with it (D222), so a page cannot set a price; what comes
 * back is the handle of the card step the order opened, or null where the venue gives
 * greetings away and nothing is held. The words are never logged.
 */
export async function handleSongOrderGreeting(
  request: Request,
  deps: SongsApiDeps,
): Promise<Response> {
  const body = await bodyOf(request)
  if (!body.ok) return body.response
  const parsed = SongOrderGreetingRequestSchema.safeParse(body.value)
  if (!parsed.success) return refusal('invalid_request', 400)
  if (!allowed(deps.asks ?? songAsks, request, parsed.data.venue))
    return refusal('rate_limited', 429)
  const form = parsed.data
  const session = songSessionOf(request, form.venue)
  const cookie = songSessionCookie(request, form.venue, session.value)
  try {
    const result = await orderGreeting(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      actionId: form.actionId,
      sessionHash: session.hash,
      greetingText: form.greetingText,
      seenMinor: form.seenMinor,
      ...(form.attachedToId === undefined ? {} : { attachedToId: form.attachedToId }),
      ...(form.receiptEmail === undefined ? {} : { receiptEmail: form.receiptEmail }),
      queueJobs: holdSteps(),
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status === 'accepted') {
      // Never the words, never the amount and never the song: the venue, and that a greeting was
      // ordered (D111).
      logInfo('song_greeting_ordered', { venueId: form.venue })
      return json(
        SongOrderGreetingReplySchema.parse({
          ok: true,
          songRequestId: result.details.songRequestId,
          payment: result.paymentHandle === undefined ? null : { handle: result.paymentHandle },
        }),
        200,
        cookie,
      )
    }
    return refused(result, cookie)
  } catch (error) {
    logError('song_order_greeting_failed', error)
    return refusal('unavailable', 500)
  }
}

/**
 * `GET /api/songs/payment` (and `POST`, `returned`): the hold the page's handle names. An unknown
 * handle, or none, is one answer (404). A step that cannot be queued is logged, and the page's next
 * poll queues it again.
 */
export async function handleSongPayment(
  request: Request,
  deps: SongsApiDeps,
  returned = false,
): Promise<Response> {
  const parsed = SongVenueQuerySchema.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  )
  if (!parsed.success) return json({ code: 'invalid_request' }, 400)
  if (!allowed(deps.reads ?? songReads, request, parsed.data.venue))
    return json({ code: 'rate_limited' }, 429)
  const handle = paymentHandleOf(request)
  if (handle === undefined) return json({ code: 'unknown_payment' }, 404)
  const queue = deps.queuePayment ?? queuePaymentStep
  try {
    const read = await readSongPayment(deps.pool, {
      tenantId: parsed.data.organization,
      venueId: parsed.data.venue,
      handle,
      returned,
      queuePayment: async (target, job) => {
        await Promise.resolve(queue(target, job)).catch((error: unknown) =>
          logError('song_payment_not_queued', error),
        )
      },
    })
    if (read === null) return json({ code: 'unknown_payment' }, 404)
    return json(SongPaymentReplySchema.parse(read))
  } catch (error) {
    logError('song_payment_failed', error)
    return json({ code: 'failed' }, 500)
  }
}

/**
 * `POST /api/songs/report` (#530, row 1.18): a guest reports his own request, one reason from the
 * fixed list, one tap. The command alone decides (it refuses a second report, a reason that cannot
 * apply to the request, and a request that is not his), and its action id makes the same tap again
 * the same report.
 *
 * It queues **no job**: a report writes an alert and a Log line and no row the published queue
 * file reads (`song_requests`, `song_supports`, `song_awaiting`), so there is no file to refresh
 * and no payment step owed. It opens no payment, so no handle is made. Nothing they sent is logged.
 */
export async function handleSongReport(request: Request, deps: SongsApiDeps): Promise<Response> {
  const body = await bodyOf(request)
  if (!body.ok) return body.response
  const parsed = SongReportRequestSchema.safeParse(body.value)
  if (!parsed.success) return reportRefusal('invalid_request', 400)
  if (!allowed(deps.asks ?? songAsks, request, parsed.data.venue))
    return reportRefusal('rate_limited', 429)
  const form = parsed.data
  const session = readSongSession(request, form.venue)
  // No cookie means no request of his: the same answer as one that is not his.
  if (session === null) return reportRefusal('request_missing', 409)
  try {
    const result = await reportSong(deps.pool, {
      tenantId: form.organization,
      venueId: form.venue,
      actionId: form.actionId,
      sessionHash: session.hash,
      songRequestId: form.songRequestId,
      reason: form.reason,
      ...(deps.now === undefined ? {} : { now: deps.now() }),
    })
    if (result.status === 'accepted') {
      logInfo('song_reported', { venueId: form.venue })
      return json(
        SongReportReplySchema.parse({ ok: true, songRequestId: form.songRequestId, state: 'open' }),
      )
    }
    return reportRefusal(songReportRefusalOf(result.code), 409)
  } catch (error) {
    logError('song_report_failed', error)
    return reportRefusal('unavailable', 500)
  }
}

function reportRefusal(code: SongReportRefusal, status: number): Response {
  return json({ ok: false, refusal: code }, status)
}
