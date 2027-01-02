// What a guest's phone does with song requests, and what it reads back (ticket #524; D162, D163,
// D165, D166, D170; decision log rows 1.3, 1.8, 1.11, 1.14, 1.15, 1.22, 1.24).
//
// The three commands of the guest's phone already exist (`ask.ts`); this file is the narrow door the
// web app's route handlers use, as `booking.ts` is for a booking page: it makes the payment handle
// (the page's secret for its own card form, given once and stored only as a hash, D127 2.2), runs
// the command through `applyService` as a guest with **no table**, and reads back only what one
// phone may see.
//
// **A request carries no table** (D170, row 1.8). Nothing here takes a table, a sitting or a bill:
// the venue arrives with the page the guest already has, and the guest is the sha-256 of his own
// session cookie (D165) and nothing else.
//
// **What a phone reads is its own.** The guest's list is the requests this session asked for, first
// or second, on tonight's service day, each with its place, whether it is with the DJ now, and how
// their own money stands (never an amount that is anybody else's, D162). Nothing about another
// guest: not a name, not a count of what they paid, not a hash. A report and the venue's reply to
// it (#530, row 1.18) are the asker's own, so they are read back only on the requests this session
// asked for itself, and never on a request somebody else opened.
//
// **A place is a fact, a time never is** (D165). The place is where the request stands in the same
// order the DJ's queue is read in (`queueOrder`); a request in the DJ's awaiting set has none ("with
// the DJ now"); a free request has none (it queues behind every paid one, so a number would promise
// what cannot move). Nothing in this file estimates a time.

import { randomBytes, randomUUID } from 'node:crypto'

import {
  alerts,
  type DbPool,
  logEntries,
  payments,
  songNights,
  songPrices,
  songRequests,
  songSettings,
  songSupports,
  songs,
  venues,
  withTenant,
  withTenantAtOneMoment,
} from '@restro/db'
import { and, asc, desc, eq, exists, inArray, isNull, sql } from 'drizzle-orm'

import { readModules } from '../../modules'
import { serviceDate } from '../../service-day'
import {
  SONG_REPORT_REASONS,
  SONG_REPORT_STATES,
  type SongReportReason,
  type SongReportState,
} from '../../song-report'
import { SONG_REPORT_KIND } from '../alert-rules'
import { applyService } from '../apply-service'
import { isFinalPaymentState } from '../capture-state'
import type { ServiceOptions } from '../engine'
import { hashPaymentHandle, type QueuePayment } from '../guest'
import { type GuestStop, paymentStop } from '../guest-stopped'
import { refundMadeInFull, refundsHeldSql } from '../refund-result'
import type { ServiceResult } from '../results'
import { queueOrder, requestStands, songPaymentAccountOf } from './rows'

/** The most requests of his own one phone reads back for a night. */
export const GUEST_SONG_REQUESTS_SHOWN = 20

/** The most songs with a live paid request one phone reads back (the wire's own limit). */
export const GUEST_LIVE_PAID_SHOWN = 200

/** A payment handle's shape: 16 random bytes, base64url (as the table's and a booking's). */
const PAYMENT_HANDLE = /^[A-Za-z0-9_-]{22}$/

/** Who asks, and for which venue. The tenant and the venue come from the page's own address. */
interface Scope {
  readonly tenantId: string
  readonly venueId: string
  readonly now?: Date
  readonly jobId?: string
  readonly queueJobs?: ServiceOptions['queueJobs']
}

/** What a guest's phone sends to ask for a song. */
export interface AskForSongInput extends Scope {
  readonly actionId: string
  /** The sha-256 of the session cookie (D165): the caller hashes it, the cookie is never stored. */
  readonly sessionHash: string
  readonly songId: string
  readonly guestName?: string | null
  /**
   * The address the payment provider sends its own confirmation of the payment to, where this guest
   * left one (D189 points 1 and 2); null or left out for none. Restro sends no payment email of its
   * own, and the address is kept no longer than the hold (D189 point 8b).
   */
  readonly receiptEmail?: string | null
  /**
   * The guest chose a free request at a venue that has a price (D162's second door, #992). The
   * command refuses it by name where the venue has not opened that door.
   */
  readonly free?: boolean
  /**
   * What the guest's button showed, in minor units, 0 for free: compared with what this costs now
   * and never charged (D222 point 6). Undefined from a page that sent none, which is refused.
   */
  readonly seenMinor: number | undefined
}

/** What a guest's phone sends to ask for a song somebody else already requested. */
export interface SupportSongInput extends Scope {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly guestName?: string | null
  /** The address the provider sends its own confirmation to, where he left one (D189 point 1). */
  readonly receiptEmail?: string | null
  /**
   * What the guest's button showed, in minor units, 0 for free: compared with what this costs now
   * and never charged (D222 point 6). Undefined from a page that sent none, which is refused.
   */
  readonly seenMinor: number | undefined
}

/** What a guest's phone sends to take his own request back while it is still waiting. */
export interface WithdrawSongInput extends Scope {
  readonly sessionHash: string
  readonly songRequestId: string
}

/** A command's answer, with the payment handle the page keeps for its card form (paid requests). */
export type GuestSongResult = ServiceResult & { readonly paymentHandle?: string }

const guestContext = (scope: Scope) => ({
  tenantId: scope.tenantId,
  venueId: scope.venueId,
  origin: 'guest' as const,
  actor: { kind: 'guest' as const },
  jobId: scope.jobId ?? `guest-songs-${randomUUID()}`,
  via: 'guest_page' as const,
  ...(scope.now === undefined ? {} : { now: scope.now }),
})

const optionsOf = (scope: Scope): ServiceOptions =>
  scope.queueJobs === undefined ? {} : { queueJobs: scope.queueJobs }

/**
 * True when the answer made a payment the page must follow with its handle. A repeat of the same
 * tap made none (`repeated`, #528): its handle would name no payment row, and a page that kept one
 * would follow a hold that does not exist, so the handle is never given out for a repeat.
 */
function madeAPayment(result: ServiceResult): boolean {
  return (
    result.status === 'accepted' &&
    result.details.repeated !== true &&
    // A free request and a free `song_supports` row open no payment at all, so neither owns a
    // handle.
    result.details.free === false
  )
}

/**
 * Asks for a song. A paid request gets a payment handle; the command only writes a payment row from
 * the handle's hash, and the worker makes the hold. A free one, whether the guest chose it
 * (`input.free`) or the venue has no price (D196), opens no payment and gets no handle: the command
 * decides, and `madeAPayment` reads its answer. A second ask for a song already requested goes to
 * that request instead (D166).
 */
export async function askForSong(pool: DbPool, input: AskForSongInput): Promise<GuestSongResult> {
  const handle = randomBytes(16).toString('base64url')
  const { result } = await applyService(
    pool,
    {
      type: 'song_request.ask',
      actionId: input.actionId,
      sessionHash: input.sessionHash,
      songId: input.songId,
      ...(input.guestName == null ? {} : { guestName: input.guestName }),
      ...(input.receiptEmail == null ? {} : { receiptEmail: input.receiptEmail }),
      // Dropping this turns a guest's free choice into a paid ask without a word (#1206).
      ...(input.free === true ? { free: true } : {}),
      ...(input.seenMinor === undefined ? {} : { seenMinor: input.seenMinor }),
      handleHash: hashPaymentHandle(handle),
    },
    guestContext(input),
    optionsOf(input),
  )
  return madeAPayment(result) ? { ...result, paymentHandle: handle } : result
}

/**
 * Adds an ask to a request somebody else asked for, at the venue's current price (row 1.5,
 * D197). Their own `song_supports` row and their own payment row, inside the command's one
 * transaction: it counts and the money is owed, or neither happens. A free request takes no
 * payment, and a repeat of the same tap takes none either (`madeAPayment`), so a lost answer can
 * never cost them twice (#528, D58).
 */
export async function supportSong(pool: DbPool, input: SupportSongInput): Promise<GuestSongResult> {
  const handle = randomBytes(16).toString('base64url')
  const { result } = await applyService(
    pool,
    {
      type: 'song_request.support',
      actionId: input.actionId,
      sessionHash: input.sessionHash,
      songRequestId: input.songRequestId,
      ...(input.guestName == null ? {} : { guestName: input.guestName }),
      ...(input.receiptEmail == null ? {} : { receiptEmail: input.receiptEmail }),
      ...(input.seenMinor === undefined ? {} : { seenMinor: input.seenMinor }),
      handleHash: hashPaymentHandle(handle),
    },
    guestContext(input),
    optionsOf(input),
  )
  return madeAPayment(result) ? { ...result, paymentHandle: handle } : result
}

/** What a guest's phone sends to report his own request (#530, row 1.18). */
export interface ReportSongInput extends Scope {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly reason: SongReportReason
}

/**
 * Files his report on his own request: one tap, one action id, so the same tap again is the same
 * report. It opens no payment and moves nothing the published queue carries, so it queues no job.
 */
export async function reportSong(pool: DbPool, input: ReportSongInput): Promise<ServiceResult> {
  const { result } = await applyService(
    pool,
    {
      type: 'song_request.report',
      actionId: input.actionId,
      sessionHash: input.sessionHash,
      songRequestId: input.songRequestId,
      reason: input.reason,
    },
    guestContext(input),
    optionsOf(input),
  )
  return result
}

/** Takes a guest's own request back while it is still waiting (row 1.15). */
export async function withdrawSong(pool: DbPool, input: WithdrawSongInput): Promise<ServiceResult> {
  const { result } = await applyService(
    pool,
    {
      type: 'song_request.withdraw',
      sessionHash: input.sessionHash,
      songRequestId: input.songRequestId,
    },
    guestContext(input),
    optionsOf(input),
  )
  return result
}

/** What a guest's phone sends to order a greeting (D203). */
export interface OrderGreetingInput extends Scope {
  readonly actionId: string
  readonly sessionHash: string
  readonly greetingText: string
  /**
   * One of their own songs tonight, to be read with (D203), or left out for a greeting read on its
   * own. It changes nothing about the money: the attachment is a request to the DJ.
   */
  readonly attachedToId?: string
  /**
   * The address the payment provider sends its own confirmation of the payment to, where this
   * guest left one (D189 points 1 and 2); null or left out for none. The command keeps it only
   * where the greeting is paid for, so a given-away greeting stores none (D189 point 8a).
   */
  readonly receiptEmail?: string | null
  /**
   * What the guest's button showed, in minor units, 0 for free: compared with what this costs now
   * and never charged (D222 point 6). Undefined from a page that sent none, which is refused.
   */
  readonly seenMinor: number | undefined
}

/**
 * Orders a greeting (D203): its own order, with its own price and its own hold, taken when the DJ
 * marks it said. A handle is minted as the ask mints one — and where the venue gives greetings away
 * the command opens no payment, so none is handed out (`madeAPayment`). The command reads what a
 * greeting costs itself: the amount the page sends is the one it showed, compared and never charged.
 */
export async function orderGreeting(
  pool: DbPool,
  input: OrderGreetingInput,
): Promise<GuestSongResult> {
  const handle = randomBytes(16).toString('base64url')
  const { result } = await applyService(
    pool,
    {
      type: 'song_request.order_greeting',
      actionId: input.actionId,
      sessionHash: input.sessionHash,
      greetingText: input.greetingText,
      ...(input.attachedToId === undefined ? {} : { attachedToId: input.attachedToId }),
      ...(input.receiptEmail == null ? {} : { receiptEmail: input.receiptEmail }),
      ...(input.seenMinor === undefined ? {} : { seenMinor: input.seenMinor }),
      handleHash: hashPaymentHandle(handle),
    },
    guestContext(input),
    optionsOf(input),
  )
  return madeAPayment(result) ? { ...result, paymentHandle: handle } : result
}

// ---------------------------------------------------------------------------------------------
// What one phone reads

/** Why a venue takes no request right now, or `null` when it does. */
export type GuestSongsDoor = 'open' | 'closed' | 'off'

/** One request of this guest's own, as his phone reads it. */
export interface GuestSongRequest {
  readonly id: string
  readonly kind: 'song' | 'greeting'
  readonly title: string | null
  readonly artist: string | null
  /**
   * Whether the **request** is free, which is what decides its block in the queue and so whether it
   * has a place number (D162). It is not always what *this* guest asked for: a song asked for free
   * that a later guest paid for is a paid request, and the guest who asked for it still owes nothing
   * (D199). `ownFree` is the one to read about their money.
   */
  readonly isFree: boolean
  /**
   * Whether **this guest's own ask** on it is free: their `song_supports` row's own kind, which no
   * later guest's tap rewrites (D199). Everything about their money reads this and not `isFree` —
   * whether they owe a card step, whether a hold of theirs can have failed, what the line says when
   * it ends — because a guest who asked for nothing to be taken has nothing to be told about money.
   */
  readonly ownFree: boolean
  /** The request's status (`waiting`, `with_dj`, `played`, `released`, …). */
  readonly status: string
  /** Where it stands among the waiting; null with the DJ now, on a free request, or once settled. */
  readonly place: number | null
  /**
   * On a greeting of their own: the song they asked it to be read with (D203), named by that
   * request's own `sq_` id, which is a row of this list too — they asked for that song or joined
   * it. Null on a greeting ordered on its own and on every song. **A request to the DJ and not a
   * promise**: the greeting's own state is what this row says, and the song's is on its own row.
   */
  readonly attachedToId: string | null
  /**
   * A greeting's standing in the DJ's tray: how many greetings ordered before it are still waiting
   * to be read (D203). Null on a song and once the greeting is over — a greeting has no place in
   * the queue, so what it shows is how many are ahead and never a number of its own.
   */
  readonly ahead: number | null
  /** This guest's own payment state (`held`, `captured`, `released`, …); null on a free request. */
  readonly moneyState: string | null
  /** The Log says this guest's own payment was held at some point (#770): the proof a release is real. */
  readonly moneyWasHeld: boolean
  /** The payment's reason where it has one, else the request's; null while nothing has ended. */
  readonly reason: string | null
  /** What this guest's own hold is for, in minor units; 0 on a free request (rule 8). */
  readonly amountMinor: number
  readonly currency: string
  /**
   * True while they may take it back: still waiting, and their own `song_supports` row not yet
   * withdrawn.
   */
  readonly canWithdraw: boolean
  /** Their own `song_supports` row was taken back. */
  readonly withdrawn: boolean
  /**
   * His own report on this request, and the venue's reply once it is closed (#530, row 1.18); null
   * where there is none. **Only on a request they asked for themselves**: a request they only added
   * an ask to is in their list too (`song_supports`, #528), and the report on it is the asker's, so
   * another guest's report and the venue's reply to it never reach this screen. Nothing here states
   * a time.
   */
  readonly report: {
    readonly state: SongReportState
    readonly reason: SongReportReason
    /** The staff's written reply, kept only once the report is closed; null before that. */
    readonly reply: string | null
  } | null
  /** He may report this request: his own ask, and no report on it yet (the command refuses the rest). */
  readonly canReport: boolean
  /** Paying stopped before their own payment was settled: how its money stands (#1290). */
  readonly stopped?: GuestStop
  /** All of what their own card was charged is refunded (#1388). */
  readonly refundedInFull?: true
}

/** What a guest's phone reads about song requests at one venue. */
export interface GuestSongsRead {
  readonly venueName: string
  readonly door: GuestSongsDoor
  /** The one price; null while the venue has set none (a free-only venue). */
  readonly price: {
    readonly requestMinor: number
    readonly greetingMinor: number | null
    readonly currency: string
  } | null
  /**
   * The venue takes greetings at all. A greeting is one order whether a song of theirs is named
   * with it or not (D203), so there is one switch and one price on this screen, and one of each in
   * the venue's record (D204).
   */
  readonly greetings: boolean
  /**
   * Whether a greeting may be given at no charge where no price is set (D196); off by default. The
   * venue has one such switch, over greetings as one kind (D203, D204).
   */
  readonly freeGreetings: boolean
  /** The venue has opened the second door: a guest may choose a free request beside a price (D162). */
  readonly freeRequests: boolean
  /**
   * The provider's ids of the songs with a **live paid request** tonight (waiting or with the DJ),
   * read only where the second door is open. The screen offers no choice for such a song and says
   * nothing about why, so a guest is never told another guest paid (D162).
   *
   * **Why carrying the list is not a D162 problem, though it reaches every phone** and is readable
   * in a network tab whatever the screen draws:
   *
   * 1. D162's rule is about amounts, and this holds none: provider ids only, never an amount, a
   *    currency, a payment state, a guest or a time. That is the reason, not an aside. Do not add
   *    any of those to it.
   * 2. The difference between a paid and a free request is already visible in the published queue:
   *    a free request has no place (D165), a paid one has. So for a song in the queue the list adds
   *    no kind of information a guest could not already infer.
   * 3. It is **not the same information as the queue**. It is read live from the database while the
   *    queue is a published file, so it can be ahead of it, and its cap is its own, not the queue's.
   *    A song past the cap is simply offered the choice, and the command refuses a free ask for a
   *    song that has a live paid request all the same.
   */
  readonly livePaid: readonly string[]
  readonly showNames: boolean
  /** How long a request may wait unplayed before the hold is released (row 1.22). */
  readonly releaseMinutes: number
  /** The venue's own time zone (IANA): the guest's clock times are the venue's. */
  readonly timeZone: string
  /** The venue's payment account can take a payment now (D125). */
  readonly canPay: boolean
  readonly mine: readonly GuestSongRequest[]
}

/**
 * What one of their requests is shown as holding, in minor units (rule 8). The `song_supports`
 * row's amount is the whole of one order's hold — a song's price, or a greeting's (D203) — so
 * nothing is added to it (#735); a free request holds nothing.
 */
export function shownMinorOf(row: {
  readonly isFree: boolean
  readonly supportAmount: number
}): number {
  return row.isFree ? 0 : row.supportAmount
}

/**
 * One report alert's `details` as his phone reads it. `details` is jsonb, so every field is checked
 * rather than trusted: a state that is not one of the three reads as `open`, a reason that is not
 * one of the four reads as `other` (the catch-all cannot be wrong in kind), and the reply is kept
 * only where the state says the report is closed. The command writes nothing else today; these are
 * guards, so that a stray row can never blank his screen.
 */
function reportOf(details: Record<string, unknown>): NonNullable<GuestSongRequest['report']> {
  const state = details.state
  const reason = details.reason
  const closed = state === 'closed'
  return {
    state: (SONG_REPORT_STATES as readonly unknown[]).includes(state)
      ? (state as SongReportState)
      : 'open',
    reason: (SONG_REPORT_REASONS as readonly unknown[]).includes(reason)
      ? (reason as SongReportReason)
      : 'other',
    reply: closed && typeof details.reply === 'string' ? details.reply : null,
  }
}

/**
 * What a phone may read at this venue now, or null for a venue that is not one of this tenant's (or
 * is archived). A session of `null` has asked for nothing yet: the list is empty.
 */
export async function readGuestSongs(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly sessionHash: string | null
    readonly now?: Date
  },
): Promise<GuestSongsRead | null> {
  const now = input.now ?? new Date()
  return withTenantAtOneMoment(pool, input.tenantId, async (tx) => {
    const [venue] = await tx
      .select({
        name: venues.name,
        timezone: venues.timezone,
        serviceDayEndsAt: venues.serviceDayEndsAt,
        settings: venues.settings,
      })
      .from(venues)
      .where(and(eq(venues.id, input.venueId), isNull(venues.archivedAt)))
    if (venue === undefined) return null
    const night = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)

    const [settings] = await tx
      .select()
      .from(songSettings)
      .where(eq(songSettings.venueId, input.venueId))
    const moduleOn = readModules(venue.settings).song_requests
    const [door] = await tx
      .select({ open: songNights.requestsOpen })
      .from(songNights)
      .where(and(eq(songNights.venueId, input.venueId), eq(songNights.serviceDate, night)))
    const [price] = await tx
      .select()
      .from(songPrices)
      .where(and(eq(songPrices.venueId, input.venueId), isNull(songPrices.endedAt)))
    const account = await songPaymentAccountOf(tx, input.venueId)

    // Where the second door is open, which songs already have a live paid request: the ones the
    // guest is offered no choice for (#992). Live is the command's own reading (`settled_at` is
    // null exactly while a request is waiting or with the DJ), so a withdrawn, played, released or
    // swept request is not in it. Read only for a venue that has opened the door and has a price.
    const freeDoorOpen = settings?.freeRequestsOn === true && price !== undefined
    const livePaid = freeDoorOpen
      ? (
          await tx
            .select({ providerRef: songs.providerRef })
            .from(songRequests)
            .innerJoin(songs, eq(songs.id, songRequests.songId))
            .where(
              and(
                eq(songRequests.venueId, input.venueId),
                eq(songRequests.serviceDate, night),
                eq(songRequests.kind, 'song'),
                eq(songRequests.isFree, false),
                isNull(songRequests.settledAt),
              ),
            )
            .orderBy(asc(songRequests.askedAt), asc(songRequests.id))
            .limit(GUEST_LIVE_PAID_SHOWN)
        ).map((row) => row.providerRef)
      : []

    const doorState: GuestSongsDoor =
      !moduleOn || settings?.requestsOn !== true ? 'off' : door?.open === true ? 'open' : 'closed'

    const mine =
      input.sessionHash === null
        ? []
        : await tx
            .select({
              id: songRequests.id,
              kind: songRequests.kind,
              title: songs.title,
              artist: songs.artist,
              isFree: songRequests.isFree,
              // Their own row's kind, beside the request's: the two differ on a song they asked for
              // free that another guest has since paid for (D199).
              ownFree: songSupports.isFree,
              status: songRequests.status,
              requestReason: songRequests.reason,
              // Their own ask, or somebody else's request they added an ask to (#528). Compared in
              // the database: the session hash itself is never selected, so it cannot reach the
              // page.
              ownAsk: sql<boolean>`${songRequests.guestSessionHash} = ${input.sessionHash}`,
              settledAt: songRequests.settledAt,
              // The song a greeting of theirs asks to be read with (D203). The words themselves are
              // not selected: this list says what each of their orders is doing, and a guest who
              // typed the words has them.
              attachedToId: songRequests.attachedToId,
              supportAmount: songSupports.amountMinor,
              currency: songRequests.currency,
              withdrawnAt: songSupports.withdrawnAt,
              moneyState: payments.state,
              moneyReason: payments.reason,
              // Read for the stop (#1290) and the full refund (#1388): none leaves this function.
              payment: {
                id: payments.id,
                providerKind: payments.providerKind,
                providerAccountRef: payments.providerAccountRef,
                capturedMinor: payments.capturedMinor,
                refundedMinor: payments.refundedMinor,
                heldMinor: refundsHeldSql,
                sharedMinor: payments.sharedMinor,
              },
              // The Log is the only record that the hold ever stood (#770): the same transaction that
              // sets a payment to `held` writes this entry. Keyed on the request (its index) and on
              // this guest's own payment, so another guest's hold proves nothing here.
              moneyWasHeld: sql<boolean>`${exists(
                tx
                  .select({ one: logEntries.seq })
                  .from(logEntries)
                  .where(
                    and(
                      eq(logEntries.tenantId, songSupports.tenantId),
                      eq(logEntries.songRequestId, songRequests.id),
                      eq(logEntries.paymentId, songSupports.paymentId),
                      eq(logEntries.kind, 'song_request.money'),
                      eq(logEntries.toState, 'held'),
                    ),
                  ),
              )}`,
            })
            .from(songSupports)
            .innerJoin(
              songRequests,
              and(
                eq(songRequests.tenantId, songSupports.tenantId),
                eq(songRequests.id, songSupports.songRequestId),
              ),
            )
            .leftJoin(songs, eq(songs.id, songRequests.songId))
            .leftJoin(
              payments,
              and(
                eq(payments.tenantId, songSupports.tenantId),
                eq(payments.id, songSupports.paymentId),
              ),
            )
            .where(
              and(
                eq(songSupports.venueId, input.venueId),
                eq(songSupports.guestSessionHash, input.sessionHash),
                eq(songRequests.serviceDate, night),
              ),
            )
            .orderBy(desc(songSupports.supportedAt))
            .limit(GUEST_SONG_REQUESTS_SHOWN)

    // How each payment of theirs stands while paying is stopped (#1290). One that ended says so.
    const stops = new Map<string, GuestStop>()
    for (const { payment, moneyState, moneyReason } of mine) {
      if (payment === null || moneyState === null || isFinalPaymentState(moneyState)) continue
      const read = { ...payment, state: moneyState, reason: moneyReason }
      const stop = await paymentStop({ tx, venueId: input.venueId }, read)
      if (stop !== undefined) stops.set(payment.id, stop)
    }

    // His own reports, from the alert each one is (#530, row 1.18), in this same transaction. Read
    // only for the requests he asked for himself: a report belongs to the guest who asked, so one
    // on a request they only added an ask to is none of theirs, and the venue's reply to it is
    // never read here. The command looks an alert up by the same three columns.
    const ownAsks = mine.filter((row) => row.ownAsk).map((row) => row.id)
    const reports =
      ownAsks.length === 0
        ? []
        : await tx
            .select({ subjectId: alerts.subjectId, details: alerts.details })
            .from(alerts)
            .where(
              and(
                eq(alerts.venueId, input.venueId),
                eq(alerts.kind, SONG_REPORT_KIND),
                inArray(alerts.subjectId, ownAsks),
              ),
            )
    const reportBySubject = new Map(
      reports.map((row) => [row.subjectId, reportOf(row.details)] as const),
    )

    // The waiting order, read the way the DJ's queue is (`queueOrder`), only when one of theirs is
    // in it: a place is where they stand in it, and nowhere else. A song nobody has paid for yet is
    // in nobody's order (`requestStands`, D207), so it has no place of its own and takes none.
    const waiting = mine.some((row) => row.status === 'waiting' && row.withdrawnAt === null)
    const order = waiting
      ? await tx
          .select({ id: songRequests.id })
          .from(songRequests)
          .where(
            and(
              eq(songRequests.venueId, input.venueId),
              eq(songRequests.serviceDate, night),
              eq(songRequests.kind, 'song'),
              inArray(songRequests.status, ['waiting']),
              requestStands(),
            ),
          )
          .orderBy(...queueOrder(), asc(songRequests.id))
      : []
    // The venue's greetings the DJ can read and has not marked yet, oldest first (D203, D207), read
    // only when one of this guest's own is waiting: they are told how many are ahead of theirs, and
    // no more, and nothing at all while their own card is not confirmed.
    const reading = mine.some(
      (row) => row.kind === 'greeting' && row.status === 'waiting' && row.withdrawnAt === null,
    )
    const toRead = reading
      ? await tx
          .select({ id: songRequests.id })
          .from(songRequests)
          .where(
            and(
              eq(songRequests.venueId, input.venueId),
              eq(songRequests.serviceDate, night),
              eq(songRequests.kind, 'greeting'),
              eq(songRequests.status, 'waiting'),
              requestStands(),
            ),
          )
          .orderBy(asc(songRequests.askedAt), asc(songRequests.id))
      : []
    const aheadOf = (id: string): number | null => {
      const index = toRead.findIndex((row) => row.id === id)
      return index < 0 ? null : index
    }
    const placeOf = (id: string): number | null => {
      const index = order.findIndex((row) => row.id === id)
      return index < 0 ? null : index + 1
    }

    return {
      venueName: venue.name,
      door: doorState,
      price:
        price === undefined
          ? null
          : {
              requestMinor: price.requestMinor,
              // The venue's one greeting price (D204), which the order command prices from too:
              // that is what makes this a quote and not a guess.
              greetingMinor: price.greetingMinor,
              currency: price.currency,
            },
      greetings: settings?.greetingsOn === true,
      freeGreetings: settings?.freeGreetingsOn === true,
      freeRequests: freeDoorOpen,
      livePaid,
      showNames: settings?.showGuestNames !== false,
      releaseMinutes: settings?.releaseMinutes ?? 90,
      timeZone: venue.timezone,
      canPay: account !== null,
      mine: mine.map((row): GuestSongRequest => {
        const withdrawn = row.withdrawnAt !== null
        const waitingNow = row.status === 'waiting' && !withdrawn
        // Their own ask only, so a guest reads neither the asker's report nor the venue's reply.
        const report = row.ownAsk ? (reportBySubject.get(row.id) ?? null) : null
        const stopped = row.payment === null ? undefined : stops.get(row.payment.id)
        return {
          id: row.id,
          kind: row.kind === 'greeting' ? 'greeting' : 'song',
          title: row.title,
          artist: row.artist,
          isFree: row.isFree,
          ownFree: row.ownFree,
          status: withdrawn ? 'withdrawn' : row.status,
          // A free request shows no place at all (D165), and a request with the DJ has none: the
          // set has no order inside it, so none is invented (D164).
          place: waitingNow && !row.isFree && row.kind === 'song' ? placeOf(row.id) : null,
          // Their own greeting's attachment, and only on a row they ordered: a request they merely
          // joined is in this list too, and its attachment, if it had one, would be another
          // guest's (D165).
          attachedToId: row.ownAsk ? row.attachedToId : null,
          ahead: waitingNow && row.kind === 'greeting' ? aheadOf(row.id) : null,
          moneyState: row.moneyState,
          moneyWasHeld: row.moneyWasHeld,
          reason: guestReasonOf({ ...row, withdrawn }),
          amountMinor: shownMinorOf(row),
          currency: row.currency,
          canWithdraw: waitingNow && row.settledAt === null,
          withdrawn,
          report,
          // What the command itself allows: his own ask, and no report on it yet. Anything else is
          // refused (`request_missing`, `report_open`), so the screen offers nothing it cannot do.
          canReport: row.ownAsk && report === null,
          ...(stopped === undefined ? {} : { stopped }),
          ...(row.moneyState === 'captured' && row.payment !== null && refundMadeInFull(row.payment)
            ? { refundedInFull: true as const }
            : {}),
        }
      }),
    }
  })
}

// ---------------------------------------------------------------------------------------------
// The payment, by the page's own handle

/** How one request's payment stands, as the page shows it. */
export type SongPaymentStanding =
  | 'preparing'
  | 'form'
  | 'held'
  | 'taken'
  | 'releasing'
  | 'released'
  | 'not_charged'
  | 'outcome_unknown'

/** The page's payment, by its handle: how it stands, and the card form's values while it is open. */
export interface SongPaymentRead {
  readonly state: SongPaymentStanding
  /** Why the hold ended, where it did; never a refund (the money was never taken). */
  readonly reason: string | null
  readonly form: {
    readonly provider: string
    readonly values: Record<string, string>
    /** When the form's time runs out and the hold is let go (`session_ends_at`, ten minutes). */
    readonly endsAt: string
  } | null
}

/** A payment state as the page shows it. */
export function standingOf(state: string, hasForm: boolean): SongPaymentStanding {
  if (state === 'awaiting_guest') return hasForm ? 'form' : 'preparing'
  if (state === 'held') return 'held'
  if (state === 'captured') return 'taken'
  // A hold being let go is not yet let go (#770): `cancelling` is its own answer.
  if (state === 'cancelling') return 'releasing'
  if (state === 'released') return 'released'
  // Restro lost access (#1290): endings of their own, and never `released`, which Restro did not do.
  if (state === 'not_charged' || state === 'outcome_unknown') return state
  return 'preparing'
}

/**
 * The reason a guest's own row carries. Their own act first; then what their payment says, which is
 * the more exact of the two; then the request's.
 *
 * A payment Restro lost access to (#1290) is read the other way round: it can say only why the
 * access went, so how the request ended is the request's to say. A refused second tap on the same
 * card (#747) is one guest's and never the request's, so it is read from their payment alone.
 */
export function guestReasonOf(row: {
  readonly withdrawn: boolean
  readonly moneyState: string | null
  readonly moneyReason: string | null
  readonly requestReason: string | null
}): string | null {
  if (row.withdrawn) return 'guest_withdrew'
  if (row.moneyState !== 'not_charged' || row.moneyReason === 'same_card') {
    return row.moneyReason ?? row.requestReason
  }
  const ending = row.requestReason === 'same_card' ? null : row.requestReason
  return ending ?? row.moneyReason
}

/**
 * The song payment the page's handle names, or null for none of this venue's (an unknown handle
 * reads as nothing, so nothing says whether another exists). Its next step is queued as a
 * booking's is: the prepare while it is priced or cancelling, the check once the card form's time
 * is over; `returned` (the guest is back from the form) queues the check at once.
 */
export async function readSongPayment(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly handle: string
    readonly returned?: boolean
    readonly queuePayment?: QueuePayment
  },
): Promise<SongPaymentRead | null> {
  if (!PAYMENT_HANDLE.test(input.handle)) return null
  const handleHash = hashPaymentHandle(input.handle)
  const found = await withTenant(pool, input.tenantId, async (tx) => {
    const [row] = await tx
      .select({
        id: payments.id,
        state: payments.state,
        providerKind: payments.providerKind,
        formValues: payments.formValues,
        sessionEndsAt: payments.sessionEndsAt,
        reason: payments.reason,
      })
      .from(payments)
      .where(
        and(
          eq(payments.handleHash, handleHash),
          eq(payments.venueId, input.venueId),
          eq(payments.kind, 'song_request'),
        ),
      )
    return row === undefined ? null : { row, now: new Date() }
  })
  if (found === null) return null
  const { row, now } = found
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
  const atForm =
    row.state === 'awaiting_guest' && Object.keys(values).length > 0 && row.sessionEndsAt !== null
  return {
    state: standingOf(row.state, atForm),
    reason: row.reason,
    form:
      atForm && row.sessionEndsAt !== null
        ? { provider: row.providerKind, values, endsAt: row.sessionEndsAt.toISOString() }
        : null,
  }
}
