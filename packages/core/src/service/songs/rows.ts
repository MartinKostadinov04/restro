// The row locks, the reads and the queue order every song-request command shares (ticket #521;
// D162 to D171, D122 §9, design §2.3).
//
// **The night's row is the first lock of every song command** (`lockSongNight`), and that is what
// makes the rest of this folder simple: two song writes of the same night can never run at the same
// time, so the awaiting-play set can be refilled at the end of any command without a second
// transaction having moved the queue underneath it. It also puts the lock order the right way around
// for the fill itself, which needs the night's row (its `awaiting_entered` counter) *and* the
// requests it promotes. `lock-order.ts` therefore ranks `song_night` before `song_request`, the
// opposite way around from reservations, where no command touches the whole night's list.
//
// A command that is given a request's id and not a night reads the request unlocked first, to learn
// which night it is on (`nightOfRequest`), then takes the night and the request in that order.
//
// Everything here locks, reads and refuses; nothing writes, except the two rows a venue must have
// before anything else can happen (`lockSongSettingsOrCreate`, `lockSongNightOrCreate`), which only
// the settings and door commands call, the awaiting-play fill, which is a write of its own, and
// `restateStandingMoney`, which is the one answer to "the money behind this request moved" and is
// shared by the four commands that can move it (D199, D207).
//
// Nothing here calls a POS or a payment provider (rule 7, D127): a command decides and writes, and
// the provider call is a worker job outside the transaction, asked for with `stx.owePaymentStep`.

import {
  paymentAccounts,
  payments,
  SONG_STANDING_PAYMENT_STATES,
  songAwaiting,
  songCooldowns,
  songNights,
  songPrices,
  songRequests,
  songSettings,
  songSupports,
  songs,
} from '@restro/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { refused, type ServiceResult } from '../results'

/** A song in Restro's own record of the music service's tracks (D173). */
export type Song = typeof songs.$inferSelect
/** One song request of a night. */
export type SongRequest = typeof songRequests.$inferSelect
/** One guest's `song_supports` row of a request, with its own payment (D166). */
export type SongSupport = typeof songSupports.$inferSelect
/** One row of a venue's song prices (D162 point 4). */
export type SongPrice = typeof songPrices.$inferSelect
/** A venue's song-request settings (D171). */
export type SongSettings = typeof songSettings.$inferSelect
/** The venue's intake state for one night (D168). */
export type SongNight = typeof songNights.$inferSelect
/** One row of the awaiting-play set (D164). */
export type SongAwaiting = typeof songAwaiting.$inferSelect

/**
 * Why a song-request command was refused, beside the machinery's codes (`results.ts`). Every one of
 * them is a named code the screen words: a refused command is never a silent no-op.
 */
export const SONG_REFUSALS = [
  /** The venue does not run song requests (D171: off until the venue turns it on). */
  'requests_off',
  /** The door to new requests is closed right now (D168). */
  'requests_closed',
  /** The venue has set no price for a request, so none can be taken (D162). */
  'no_price',
  /**
   * What the guest's button showed is not what this would cost now, up or down, free and paid
   * included (D222 point 6). Carries both amounts and the currency (`oldMinor`, `newMinor`,
   * `currency`): the guest confirms the new one or steps back.
   */
  'price_changed',
  /** The page sent no amount to compare, so it is out of date (D222). */
  'page_outdated',
  /** The venue does not allow free requests (D171: off wherever a price is set). */
  'free_not_allowed',
  /** This guest already has as many free requests waiting as the venue allows (D193). */
  'free_limit_reached',
  /** The venue takes no greetings (D203: a greeting is one thing, and one switch turns it on). */
  'greetings_off',
  /**
   * The greeting would be free, and the venue has not given greetings away: the venue has set no
   * greeting price, and its no-charge switch is off, which is the default because giving one away
   * is the venue's to choose and saying nothing is saying no (D196, D203).
   */
  'free_greeting_not_allowed',
  /** Restro holds no such song: the search records it before a request may name it (D173). */
  'song_missing',
  /** This venue has no such request tonight. */
  'request_missing',
  /**
   * The request is finished: nothing moves it any more. Also an old tap that arrives again after its
   * guest took that ask back and asked anew (#1233): the ask it made is over.
   */
  'request_settled',
  /** The same song was played too recently (D168: the venue's same-song cooldown; D209). */
  'song_on_cooldown',
  /**
   * Nothing of this request is a queue place to add an ask to: only a song can take a second ask
   * (D166). A greeting is never in the queue file and its `place` is always null, so a
   * `song_supports` row of one would hold a guest's money for a place that does not exist (#748).
   * No tap reaches this: the guest's screen offers the button on songs alone, so the code has no
   * words of its own there.
   */
  'not_supportable',
  /** This guest has already added an ask to this request; a second tap changes nothing. */
  'already_supporting',
  /** This guest has asked for no such request too, so there is nothing of theirs to take back. */
  'not_supporting',
  /** The request has reached the DJ, so the guest can no longer take it back (D163, row 1.15). */
  'already_with_dj',
  /** This venue has no such backing of a request tonight (#1028). */
  'backing_missing',
  /**
   * The song a greeting asks to be read with is not one of this guest's own, or this venue does not
   * hold it tonight (D203): the two are one code, because a guest is told the same thing by both
   * and neither says anything about somebody else's request.
   *
   * The four `attachment_` codes have no words on the guest's screen yet — Menu design writes them
   * from D203, on the greeting screen's own ticket — so they read as `unavailable` until it does.
   */
  'attachment_not_yours',
  /** What the greeting asks to be read with is a greeting of this guest's, not a song (D203). */
  'attachment_not_a_song',
  /**
   * The song has already played, or ended some other way, so there is nothing left to read the
   * greeting with (D203: an attachment no longer attachable refuses the order rather than quietly
   * dropping, because the guest asked for words with that song).
   */
  'attachment_settled',
  /**
   * This guest already has as many greetings waiting for the DJ as the platform allows
   * (`GREETINGS_WAITING_PER_GUEST`, D203). It caps what is waiting and not what they may buy: a
   * greeting the DJ has marked leaves room for the next one.
   */
  'greeting_limit_reached',
  /** The request has no play-mark to undo. */
  'not_marked',
  /** The sixty seconds to undo the play-mark have passed (D164, row 1.20), or its money was taken. */
  'undo_window_closed',
  /** The hold has already reached a final state; a repeat changes nothing. */
  'hold_settled',
  /**
   * The money of this `song_supports` row is not the worker's to take yet: the request is not
   * marked played, or the sixty seconds to undo the mark are still running (D163, D164).
   */
  'capture_not_due',
  /** The venue's payment account cannot take a payment now (D125): no request is taken. */
  'paying_unavailable',
  // A paid request arrived with no payment handle: the page must mint one, as a booking's does.
  'no_payment_handle',
  /** The door is already in the state the command asks for. */
  'door_unchanged',
  /** The automatic stop already closed this night once and the DJ reopened it: his hand wins (D168). */
  'already_auto_stopped',
  /** The guest already reported this request: while it is open and after it is closed (#530). */
  'report_open',
  /** The reason cannot be a fact about this request (`song` on a greeting, `money` on a free one). */
  'reason_not_applicable',
  /** This venue has no such report. */
  'report_missing',
  /** The report is closed, with its reply: nothing moves it any more. */
  'report_closed',
  /** A report cannot be closed without a written reply. */
  'reply_required',
  /** The night's intake was never opened, so there is nothing to close or to sweep. */
  'night_missing',
] as const

/** One song-request refusal code. */
export type SongRefusal = (typeof SONG_REFUSALS)[number]

/** Refuses with one of this folder's codes, or one of the machinery's. */
export function refuse(code: SongRefusal | (string & {})): ServiceResult {
  return refused(null, code)
}

/**
 * How long the DJ has to undo a play-mark (D164, decision log row 1.20: "the MVP's 60-second undo
 * of a start comes across with it"). Not a venue setting: it is the length of a mis-tap, the same
 * everywhere. Nothing of a guest's money is taken while it runs, and no new request for the song is
 * taken either (D209). The owner's setting names its length in words (`sg_same_d`).
 */
export const MARK_UNDO_MS = 60_000

/**
 * How long after a play-mark the worker may ask the provider for the money (#1241), and the moment
 * from which no undo is accepted any more, whenever it was tapped. An undo is judged by the moment
 * its transaction began and may then wait for its locks, one after another and two seconds at most
 * each (`engine.ts`): the ten seconds past the DJ's minute are longer than those waits together.
 *
 * **The two sides read one clock under one lock**, which is what makes the bound real: the worker's
 * last look (`songHoldDue`) and the undo (`undoSongMark`) both take the night's row and then read
 * the database's `clock_timestamp()`. An undo that had the night first has committed, so the worker
 * finds no mark; one that gets it after reads a later time and is refused.
 */
export const SONG_TAKE_AFTER_MS = MARK_UNDO_MS + 10_000

/**
 * How many greetings one guest may have waiting for the DJ at once (D203, the lead's call on it).
 * A platform constant and not a venue switch, as the undo window above is: it is the length of
 * what a DJ can read, the same everywhere.
 *
 * **It caps what is waiting, not what a guest may buy.** A greeting the DJ has marked — said or
 * won't read — is no longer waiting and leaves room for the next one, so a guest may order as many
 * through the night as they like.
 */
export const GREETINGS_WAITING_PER_GUEST = 3

/**
 * Why a request did not play, as the short fixed list the DJ taps from (D167: "a short fixed reason
 * list, one tap"), plus the four the platform writes itself. Never free text, and never anything a
 * guest typed.
 */
export const SONG_REASONS = [
  /** It does not fit the set. */
  'not_my_set',
  /** It was played too recently, by us or by the DJ's own software. */
  'played_recently',
  /** It is not right for this room tonight. */
  'not_for_tonight',
  /** The DJ could not find it in his own library. */
  'not_in_library',
  /**
   * The greeting's wording was refused. Nothing writes it since D203: the DJ's "won't read" mark is
   * the refusal now and carries one of `SONG_DJ_REASONS`. It stays because the rows of past nights
   * hold it.
   */
  'greeting_refused',
  /** The guest took his own request back while it was still waiting (D163, row 1.15). */
  'guest_withdrew',
  /** It waited longer than the venue's release time, so the money went back (D163). */
  'not_played_in_time',
  /** The night ended before it could be played (decision log row 1.13). */
  'night_ended',
] as const

/** One reason a request did not play. */
export type SongReason = (typeof SONG_REASONS)[number]

/**
 * Why a *hold* ended, where the request itself says nothing (ticket #523). These are the provider's
 * own endings, and they are kept apart from `SONG_REASONS` on purpose: those eight answer "why did
 * the song not play", which is what the DJ's screen and the guest's message read; these six answer
 * "why is this card no longer held", which only the money's own Log entry reads (`same_card`, #747,
 * is also read by the guest's own line, because it is his tap that was refused). Every one of them
 * is still a release and never a refund (decision log row 1.18).
 */
export const SONG_HOLD_REASONS = [
  /** The provider would not authorise the card at all: nothing was ever held. */
  'hold_refused',
  /** The provider no longer holds it: its own authorisation deadline ran out (D127). */
  'hold_expired',
  /** Our hold call had no answer: whatever it made was found and let go (D127 3.9). */
  'hold_unknown',
  /** The guest never finished the card form, so no hold was completed. */
  'card_not_completed',
  /** The venue's payment account cannot take a payment now (D125). */
  'paying_unavailable',
  /**
   * The song played, the capture was refused, and the hold was let go: the venue lost the sale and
   * nothing was taken from the guest. D163 puts that loss on the venue on purpose.
   */
  'capture_refused',
  /**
   * Another `song_supports` row's hold, or the asker's own, already stands on this card behind the
   * same request (#747): this one does not count, and its hold is let go. Nothing was taken.
   */
  'same_card',
] as const

/**
 * Every reason a song payment can be released with: why the song did not play, or why the hold
 * itself ended. A capture has no reason — it has an amount.
 */
export const SONG_MONEY_REASONS = [...SONG_REASONS, ...SONG_HOLD_REASONS] as const

/** One reason a song payment was released. */
export type SongMoneyReason = (typeof SONG_MONEY_REASONS)[number]

/** The reasons the DJ himself taps: D167's four, with no platform reason among them. */
export const SONG_DJ_REASONS = [
  'not_my_set',
  'played_recently',
  'not_for_tonight',
  'not_in_library',
] as const satisfies readonly SongReason[]

// ---------------------------------------------------------------------------------------------
// The venue's settings and prices

/** The venue's song settings, or null when it has none: a venue with none runs no requests. */
export async function readSongSettings(stx: ServiceTx): Promise<SongSettings | null> {
  const [row] = await stx.tx
    .select()
    .from(songSettings)
    .where(eq(songSettings.venueId, stx.venueId))
  return row ?? null
}

/** The venue's song settings, locked; null when it has none. */
export async function lockSongSettings(stx: ServiceTx): Promise<SongSettings | null> {
  const [row] = await stx.tx
    .select()
    .from(songSettings)
    .where(eq(songSettings.venueId, stx.venueId))
    .for('update')
  return row ?? null
}

/**
 * The venue's song settings, locked, created with D171's defaults when it has none. Only the
 * settings commands and the DJ's own set-size control call it: every other path reads instead, so a
 * venue nobody has set up takes no requests and no row is written behind anyone's back.
 */
export async function lockSongSettingsOrCreate(stx: ServiceTx): Promise<SongSettings> {
  const existing = await lockSongSettings(stx)
  if (existing !== null) return existing
  await stx.tx
    .insert(songSettings)
    .values({ tenantId: stx.tenantId, venueId: stx.venueId, ...stx.provenance })
    .onConflictDoNothing()
  const created = await lockSongSettings(stx)
  if (created === null) throw new Error('the venue song settings could not be written')
  return created
}

/** The venue's current prices (the row with no end), or null when it has set none. */
export async function currentSongPrice(stx: ServiceTx): Promise<SongPrice | null> {
  const [row] = await stx.tx
    .select()
    .from(songPrices)
    .where(and(eq(songPrices.venueId, stx.venueId), isNull(songPrices.endedAt)))
  return row ?? null
}

/** The venue's current prices, locked: what a price change ends and a new request reads. */
export async function lockCurrentSongPrice(stx: ServiceTx): Promise<SongPrice | null> {
  const [row] = await stx.tx
    .select()
    .from(songPrices)
    .where(and(eq(songPrices.venueId, stx.venueId), isNull(songPrices.endedAt)))
    .for('update')
  return row ?? null
}

// ---------------------------------------------------------------------------------------------
// The night: the first lock of every command

/**
 * The night's record, locked. Every song command takes this first (see this file's head), which is
 * why nothing else in the folder has to reason about two writes of one night at once. Null when the
 * night has no row, which means intake was never opened: the door is closed.
 */
export async function lockSongNight(
  stx: ServiceTx,
  serviceDate: string,
): Promise<SongNight | null> {
  stx.rows.claim('song_night', [`${stx.venueId}:${serviceDate}`])
  const [row] = await stx.tx
    .select()
    .from(songNights)
    .where(and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, serviceDate)))
    .for('update')
  return row ?? null
}

/** The night's record, locked, created closed when the night has none. */
export async function lockSongNightOrCreate(
  stx: ServiceTx,
  serviceDate: string,
): Promise<SongNight> {
  const existing = await lockSongNight(stx, serviceDate)
  if (existing !== null) return existing
  await stx.tx
    .insert(songNights)
    .values({ tenantId: stx.tenantId, venueId: stx.venueId, serviceDate, ...stx.provenance })
    .onConflictDoNothing()
  const [created] = await stx.tx
    .select()
    .from(songNights)
    .where(and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, serviceDate)))
    .for('update')
  if (created === undefined) throw new Error("the night's song record could not be written")
  return created
}

/**
 * Which night a request is on, read without a lock so the night's row can be taken first. A request
 * never changes its night, so the answer cannot go stale between this read and the lock.
 */
export async function nightOfRequest(stx: ServiceTx, requestId: string): Promise<string | null> {
  const [row] = await stx.tx
    .select({ serviceDate: songRequests.serviceDate })
    .from(songRequests)
    .where(and(eq(songRequests.id, requestId), eq(songRequests.venueId, stx.venueId)))
  return row?.serviceDate ?? null
}

// ---------------------------------------------------------------------------------------------
// The requests

/** Locks one request of this venue, or null when the venue has no such request. */
export async function lockSongRequest(
  stx: ServiceTx,
  requestId: string,
): Promise<SongRequest | null> {
  stx.rows.claim('song_request', [requestId])
  const [row] = await stx.tx
    .select()
    .from(songRequests)
    .where(and(eq(songRequests.id, requestId), eq(songRequests.venueId, stx.venueId)))
    .for('update')
  return row ?? null
}

/**
 * The night and the request a command was given, both locked and in the right order, or the code to
 * refuse with. Every command that names a request starts here.
 */
export async function lockRequestOnItsNight(
  stx: ServiceTx,
  requestId: string,
): Promise<
  { readonly night: SongNight; readonly request: SongRequest } | { readonly refusal: SongRefusal }
> {
  const serviceDate = await nightOfRequest(stx, requestId)
  if (serviceDate === null) return { refusal: 'request_missing' }
  const night = await lockSongNightOrCreate(stx, serviceDate)
  const request = await lockSongRequest(stx, requestId)
  if (request === null) return { refusal: 'request_missing' }
  return { night, request }
}

/**
 * The id of the live request for this song tonight, or null, read without locking it: one request
 * is live at most (`song_requests_live_song_unique`), and the caller holds the night, so no other
 * can be asked for meanwhile.
 */
export async function liveRequestIdForSong(
  stx: ServiceTx,
  serviceDate: string,
  songId: string,
): Promise<string | null> {
  const [found] = await stx.tx
    .select({ id: songRequests.id })
    .from(songRequests)
    .where(
      and(
        eq(songRequests.venueId, stx.venueId),
        eq(songRequests.serviceDate, serviceDate),
        eq(songRequests.songId, songId),
        isNull(songRequests.settledAt),
      ),
    )
  return found?.id ?? null
}

/** Locks the live request for this song tonight, if the night has one (D166). */
export async function lockLiveRequestForSong(
  stx: ServiceTx,
  serviceDate: string,
  songId: string,
): Promise<SongRequest | null> {
  const id = await liveRequestIdForSong(stx, serviceDate, songId)
  return id === null ? null : await lockSongRequest(stx, id)
}

/** Locks every request of a night that is not finished yet, in id order. */
export async function lockOpenNightRequests(
  stx: ServiceTx,
  serviceDate: string,
): Promise<SongRequest[]> {
  return await lockRequestsWhere(
    stx,
    and(
      eq(songRequests.venueId, stx.venueId),
      eq(songRequests.serviceDate, serviceDate),
      isNull(songRequests.settledAt),
    ),
  )
}

/** Locks every request of a night whose release time has run out (D163), in id order. */
export async function lockExpiredRequests(
  stx: ServiceTx,
  serviceDate: string,
  now: Date,
): Promise<SongRequest[]> {
  return await lockRequestsWhere(
    stx,
    and(
      eq(songRequests.venueId, stx.venueId),
      eq(songRequests.serviceDate, serviceDate),
      isNull(songRequests.settledAt),
      lte(songRequests.releaseBy, now),
    ),
  )
}

/** Finds the matching requests, then locks them in one call, in id order (the lock order). */
async function lockRequestsWhere(
  stx: ServiceTx,
  where: ReturnType<typeof and>,
): Promise<SongRequest[]> {
  const ids = await stx.tx.select({ id: songRequests.id }).from(songRequests).where(where)
  if (ids.length === 0) return []
  const fresh = stx.rows.claim(
    'song_request',
    ids.map((row) => row.id),
  )
  if (fresh.length === 0) return []
  return await stx.tx
    .select()
    .from(songRequests)
    .where(and(inArray(songRequests.id, fresh), eq(songRequests.venueId, stx.venueId)))
    .orderBy(asc(songRequests.id))
    .for('update')
}

// ---------------------------------------------------------------------------------------------
// The `song_supports` rows and their money

/** The `song_supports` rows of one request that have not been taken back, oldest first. */
export async function supportsOf(stx: ServiceTx, requestId: string): Promise<SongSupport[]> {
  return await stx.tx
    .select()
    .from(songSupports)
    .where(and(eq(songSupports.songRequestId, requestId), isNull(songSupports.withdrawnAt)))
    .orderBy(asc(songSupports.supportedAt))
}

/**
 * Which request a backing belongs to, read without a lock so the night and the request can be
 * taken first — the same shape as `nightOfRequest`, and safe for the same reason: a backing never
 * moves to another request.
 */
export async function requestOfBacking(stx: ServiceTx, backingId: string): Promise<string | null> {
  const [row] = await stx.tx
    .select({ songRequestId: songSupports.songRequestId })
    .from(songSupports)
    .where(and(eq(songSupports.id, backingId), eq(songSupports.venueId, stx.venueId)))
  return row?.songRequestId ?? null
}

/**
 * One backing of this venue by its own `sb_` id (#1028), or null where the venue has none. Read
 * under the request's lock, which the night's row already serialises, exactly as the capture path
 * reads a backing under its payment's and its request's locks (`lockSongPayment`).
 */
export async function backingById(stx: ServiceTx, backingId: string): Promise<SongSupport | null> {
  const [row] = await stx.tx
    .select()
    .from(songSupports)
    .where(and(eq(songSupports.id, backingId), eq(songSupports.venueId, stx.venueId)))
  return row ?? null
}

/** This guest's own `song_supports` row of a request, taken back or not. */
export async function supportOf(
  stx: ServiceTx,
  requestId: string,
  guestSessionHash: string,
): Promise<SongSupport | null> {
  const [row] = await stx.tx
    .select()
    .from(songSupports)
    .where(
      and(
        eq(songSupports.songRequestId, requestId),
        eq(songSupports.guestSessionHash, guestSessionHash),
      ),
    )
  return row ?? null
}

/**
 * What the worker is to do with one guest's held money (D163), from the request and that
 * guest's own row alone. **This is the whole of the "a hold can only be captured by a
 * play-mark" rule** (#521's acceptance): `capture` is returned for a request marked played and for
 * nothing else, and not even for that while the sixty seconds to undo the mark are still running.
 * It says what may be written down; the worker asks the provider for the money only some seconds
 * later still (`SONG_TAKE_AFTER_MS`, #1241). Every other outcome — not played, withdrawn, the
 * ninety-minute release, the night's sweep — is `release`, which is a release and never a refund
 * (decision log row 1.18): nothing was taken, so there is nothing to give back.
 *
 * A guest who took their own ask back is let go whatever the request does afterwards, so one
 * guest leaving never costs the others their place (D166).
 *
 * **A hold is taken whole or let go whole** (D203). It held one order's price — a song's, or a
 * greeting's — and the mark on that order decides the whole of it: a greeting is its own order with
 * its own mark now, so no part of one order's hold is ever kept back for another's words.
 */
export function songPaymentStep(
  request: Pick<SongRequest, 'status' | 'markedAt'>,
  support: Pick<SongSupport, 'withdrawnAt' | 'amountMinor'>,
  now: Date,
): 'capture' | 'release' | 'wait' {
  if (support.withdrawnAt !== null) return 'release'
  if (request.status === 'played') {
    if (request.markedAt === null) return 'wait'
    if (now.getTime() - request.markedAt.getTime() < MARK_UNDO_MS) return 'wait'
    return support.amountMinor > 0 ? 'capture' : 'release'
  }
  if (request.status === 'waiting' || request.status === 'with_dj') return 'wait'
  return 'release'
}

/**
 * The database's clock at this very moment, unlike `stx.dbNow()`, which is when the transaction
 * began. Read once the night's lock is held, it is never earlier than what any command that had the
 * night before read there (`SONG_TAKE_AFTER_MS`).
 */
export async function clockNow(stx: ServiceTx): Promise<Date> {
  const [row] = await stx.tx
    .select({ now: sql`clock_timestamp()`.mapWith(songNights.updatedAt) })
    .from(sql`(select 1) as one`)
  if (row === undefined) throw new Error('the database gave no time')
  return row.now
}

/**
 * Owes the worker a step on every payment of this request that is not settled yet. Answers how
 * many of them hold a guest's money right now (state `held`): what a refusal lets go of, so the
 * face words it from what the command did and never from a flag on the row (#1088).
 */
export async function owePaymentStepsOf(stx: ServiceTx, requestId: string): Promise<number> {
  const rows = await stx.tx
    .select({ id: payments.id, state: payments.state })
    .from(payments)
    .where(
      and(
        eq(payments.songRequestId, requestId),
        eq(payments.venueId, stx.venueId),
        isNull(payments.settledAt),
      ),
    )
    .orderBy(asc(payments.id))
  for (const row of rows) stx.owePaymentStep(row.id)
  return rows.filter((row) => row.state === 'held').length
}

/**
 * The venue's payment account, when it can take a payment now (D125, as a prepayment reads it). Its
 * own read rather than a shared one, so this folder imports nothing from another feature's folder;
 * the two are worth folding into one `paying/account.ts` once a third kind of payment arrives — a
 * follow-up of this ticket, not a change to the reservation side underneath it.
 */
export async function songPaymentAccountOf(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
): Promise<{ readonly providerKind: string } | null> {
  const [account] = await tx
    .select({
      state: paymentAccounts.state,
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      pausedAt: paymentAccounts.payingPausedAt,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  if (account === undefined || account.state !== 'connected' || account.accountRef === null) {
    return null
  }
  return account.pausedAt === null ? { providerKind: account.providerKind } : null
}

// ---------------------------------------------------------------------------------------------
// The queue and the awaiting-play set

/**
 * What a request's payment total is read from (D193): the `song_supports` rows not taken back whose
 * payment stands (`held`, and `captured` once the song is played), and every such `song_supports`
 * row of a free request, which has no payment to wait for (D162). The one place this filter is
 * written, shared by the money and the count so the two cannot drift apart. Used inside a
 * correlated sub-select, derived on every read and stored nowhere; `song_supports_pkey` starts with
 * the tenant and the request, so it is a primary-key range scan.
 *
 * `cancelling` is left out on purpose, although a `cancelling` payment may still be captured
 * (`CAPTURABLE_STATES`): the guest's own screen already shows it as ended (`songStage`), so it
 * must not hold a place. `is_free` is tested and not `payment_id is null`: the check constraint
 * `song_supports_payment` makes them the same, and `is_free` is the column that says it.
 */
function standingSupportRows() {
  const standing = sql.join(
    SONG_STANDING_PAYMENT_STATES.map((state) => sql`${state}`),
    sql`, `,
  )
  return sql`
      from ${songSupports}
      left join ${payments}
        on ${payments.tenantId} = ${songSupports.tenantId}
       and ${payments.id} = ${songSupports.paymentId}
     where ${songSupports.tenantId} = ${songRequests.tenantId}
       and ${songSupports.songRequestId} = ${songRequests.id}
       and ${songSupports.withdrawnAt} is null
       and (${songSupports.isFree} or ${payments.state} in (${standing}))`
}

/**
 * Whether a request **stands** (D207): at least one guest behind it asked free, or has a hold that
 * stands. It is `standingSupportRows` and nothing else, so what stands in the queue's order, in the
 * counts and in what the DJ is shown can never be three different answers. Derived on every read
 * and stored nowhere.
 *
 * This is the one condition that keeps a request nobody has paid for yet from the DJ, from the
 * published file and from every guest's place: a paid request is the DJ's business from the moment
 * a guest's card is confirmed, never from the tap. For a `where` alone: a request the DJ already
 * has stays theirs whatever its money does (D166), so callers ask this of a `waiting` one only.
 */
export function requestStands() {
  return sql`exists (select 1 ${standingSupportRows()})`
}

/** `requestStands` asked of one request, for a command that already holds it. */
export async function standsNow(stx: ServiceTx, requestId: string): Promise<boolean> {
  const [row] = await stx.tx
    .select({ id: songRequests.id })
    .from(songRequests)
    .where(
      and(eq(songRequests.id, requestId), eq(songRequests.venueId, stx.venueId), requestStands()),
    )
  return row !== undefined
}

/**
 * The money standing behind a request, in minor units (D193, #946): the sum of the standing
 * payments' `amount_minor` (rule 8, never a float), and 0 for a request with none, which is every
 * free one. `supporters`, the number every screen shows, is not changed: it still counts every
 * guest who has asked for the request. Only the order reads this. It is a sum of the standing rows
 * and never of every payment ever opened, so a hold the guest let go or took back adds nothing.
 */
function standingAmount() {
  return sql<number>`(
    select coalesce(sum(${payments.amountMinor}), 0)::bigint
    ${standingSupportRows()}
  )`
}

/**
 * How many of a request's guests are real (#747, D166): the standing `song_supports` rows of
 * `standingSupportRows`, counted. It orders the **free** block only, and `supporters`, the number
 * every screen shows, is not changed: it still counts every guest who has asked for the request, a
 * tap that never became a hold included.
 */
function realSupporters() {
  return sql<number>`(select count(*)::int ${standingSupportRows()})`
}

/**
 * When the money standing behind a request came in (D199): the `created_at` of the standing
 * payments of `standingSupportRows`, which is the moment that guest tapped. Null where nothing
 * stands, which is every free request and every paid one whose holds have all gone — the same rows
 * `standingAmount` sums to 0, because a paid `song_supports` row always has an amount above zero
 * (`song_supports_payment`).
 *
 * The **first** payment, which breaks a tie in the paid block (Martin, 12-09). For an ordinary paid
 * request it is the ask itself, so nothing else about D193's order moves; for a song moved to the
 * paid block it is the paying guest's join, which is the point — the first asker's hours-old time
 * is not what that song's money arrived at. The song moves when that guest's card is confirmed
 * (D207), and its place is still counted from their tap.
 *
 * It needs no new column: the time is on the payment rows the order already reads, through the one
 * filter `standingSupportRows` writes.
 */
function firstStandingPaymentAt() {
  // `min(...)` is its own chunk and the rows are theirs: a column at the **top level** of a piece
  // of SQL that is handed to `select` as a field is written without its table where the select has
  // one table, and these columns are another table's. Keeping every column one chunk deep is what
  // keeps the subselect readable to Postgres (`column reference "tenant_id" is ambiguous`).
  const picked = sql`min(${payments.createdAt})`
  // The column's own decoder, because a bare expression is handed back as the driver's text: with
  // it, this moment is read exactly as `asked_at` beside it is, and the two can be compared.
  return sql`(select ${picked} ${standingSupportRows()})`.mapWith(payments.createdAt)
}

/**
 * The payment `firstStandingPaymentAt` reads the time of, for one request: the earliest that stands
 * behind it, or null where none does. For a command that already holds the request's night, which is
 * what keeps the answer true until it commits: every write of a song payment's state takes that
 * night first, so the payment itself is read here and not locked.
 */
export async function firstStandingPaymentOf(
  stx: ServiceTx,
  requestId: string,
): Promise<string | null> {
  const first = sql`select ${payments.id} ${standingSupportRows()}
     and ${payments.id} is not null
   order by ${payments.createdAt}, ${payments.id}
   limit 1`
  const [row] = await stx.tx
    .select({ id: sql<string | null>`(${first})` })
    .from(songRequests)
    .where(and(eq(songRequests.id, requestId), eq(songRequests.venueId, stx.venueId)))
  return row?.id ?? null
}

/**
 * The payment states in which a guest's money is committed to a request **and still alive**: the
 * hold stands or has been taken (`SONG_STANDING_PAYMENT_STATES`, read from there rather than spelt
 * again), or `priced`, the step that owes the worker the provider's hold and is transient by
 * design. `awaiting_guest`, the open card form, is alive too but only while that form has not run
 * out, so it carries its own condition below rather than sitting in this list. `released`,
 * `cancelling` and every failure are out: that money has gone, or is going.
 *
 * Read for one purpose only — the release window below.
 */
const SONG_COMMITTING_PAYMENT_STATES = ['priced', ...SONG_STANDING_PAYMENT_STATES] as const

/**
 * When the newest money committed to a request came in (D199, D200, #1024): the `created_at` of its
 * newest payment row that is still alive, which is the moment that guest tapped. Null where nothing
 * is committed, which is every free request and every paid one whose payments have all gone.
 *
 * **This is the one place the release window's start is read from**, for a song still waiting and
 * for one the DJ already has alike (`releaseAt`). It counts from the **tap** and not from the
 * provider's confirmation of the hold: a guest commits when they tap, and the window the venue set
 * is theirs from that moment, not from whenever the worker's call comes back (#1024).
 *
 * **A card form the guest walked away from moves nothing.** Its row reads `awaiting_guest` until a
 * job lets it go, and that job is queued when the guest's own page is read and finds it overdue
 * (`guest.ts`), so between the form's ten minutes running out and somebody looking, the state alone
 * says "alive" about a row that is dead. Its own deadline is what is read instead
 * (`session_ends_at`, written when the form opens): no new timeout is invented here, and opening a
 * form over and over cannot hold a song in the queue past its window without paying for it.
 *
 * The row filter is `standingSupportRows`'s otherwise: the guest's own `song_supports` row, not
 * taken back, and its payment. A free row has no payment and so no time, which is right — nothing
 * was committed to count a window from.
 */
function newestCommittedPaymentAt() {
  const committing = sql.join(
    SONG_COMMITTING_PAYMENT_STATES.map((state) => sql`${state}`),
    sql`, `,
  )
  // One nested chunk, columns and all, for the reason `firstStandingPaymentAt` carries: a column at
  // the top level of SQL handed to `select` as a field loses its table name.
  const newest = sql`
    select max(${payments.createdAt})
      from ${songSupports}
      join ${payments}
        on ${payments.tenantId} = ${songSupports.tenantId}
       and ${payments.id} = ${songSupports.paymentId}
     where ${songSupports.tenantId} = ${songRequests.tenantId}
       and ${songSupports.songRequestId} = ${songRequests.id}
       and ${songSupports.withdrawnAt} is null
       and (${payments.state} in (${committing})
            or (${payments.state} = 'awaiting_guest'
                and ${payments.sessionEndsAt} is not null
                and ${payments.sessionEndsAt} > now()))`
  return sql`(${newest})`.mapWith(payments.createdAt)
}

/**
 * The order the queue is read in (D193, decision log row 1.10a point 2, D199), as five keys:
 *
 * 1. paid before free (D162: a free request is queued behind the paid); this key comes first so
 *    the two blocks never interleave;
 * 2. the most money standing on the request (D193, #946). It is `0` on every free request, so it
 *    is flat across the free block and orders the paid block only;
 * 3. the most real guests (D193, the count of D166). It is `0` on every paid request, so it is flat
 *    across the paid block and orders the free block only: a paid tie is never broken by the count,
 *    only by the earlier time below it (two guests at 10 lv hold what one guest at 20 lv holds
 *    after a price change);
 * 4. the earliest time the request has to its name — in the free block its ask, and in the paid
 *    block its **first standing payment** (D199, Martin 12-09). The two are the same moment for a
 *    request asked for as paid, so this is D193's own key under another name there; for a song a
 *    later guest paid for, it is that guest's join rather than the first asker's hours-old ask.
 *    Every reader of this order leaves out a request that does not stand (`requestStands`, D207),
 *    so a paid request holding no money is here only where a guest joined it free after the venue
 *    cleared its price (D197): it has no payment time to read and falls back on its ask;
 * 5. the earliest ask, which breaks what is left: two paid requests whose first payments came in at
 *    the same moment. Within one block key 4 is already the ask or newer, so this never reorders
 *    the free block.
 *
 * So among paid requests the order is the total standing amount, and among free requests the
 * number of standing guests (D193: nothing is paid on a free song, so the guests who asked for
 * it are the only sign of interest), with `is_free` first and the earlier time breaking a tie in
 * both. Computed on every read, so the order is a fact about the rows and never a number
 * somebody has to keep in step; each key is a correlated primary-key range scan.
 */
export function queueOrder() {
  return [
    asc(songRequests.isFree),
    desc(sql`case when ${songRequests.isFree} then 0 else ${standingAmount()} end`),
    desc(sql`case when ${songRequests.isFree} then ${realSupporters()} else 0 end`),
    asc(
      sql`case when ${songRequests.isFree} then ${songRequests.askedAt}
               else coalesce(${firstStandingPaymentAt()}, ${songRequests.askedAt}) end`,
    ),
    asc(songRequests.askedAt),
  ]
}

/** What one request's money is now: how much stands, and when the newest of it was committed. */
interface RequestMoney {
  /** Minor units (rule 8); 0 where nothing stands (`standingAmount`). */
  readonly minor: number
  /** The newest committed payment's own moment (`newestCommittedPaymentAt`); null where none. */
  readonly newestAt: Date | null
}

/**
 * One request's money, in one read: the amount standing behind it, through the one filter
 * (`standingSupportRows`) the queue's order reads it through so the two can never disagree about
 * what stands, and the moment its newest committed payment was made, through the one filter the
 * release window is counted from (`newestCommittedPaymentAt`).
 *
 * The two are deliberately different filters, for two different questions: a place in the queue is
 * owed to money the provider holds, and the window is owed to the guest from their own tap (#1024).
 *
 * The sum is a `bigint`, which the driver hands back as a string: it is cast in the database, as
 * every other read of these amounts is, so a zero arrives here as a number and never as `'0'`.
 */
async function requestMoneyOf(stx: ServiceTx, requestId: string): Promise<RequestMoney> {
  const [row] = await stx.tx
    .select({
      minor: sql<number>`(${standingAmount()})::int`,
      newestAt: newestCommittedPaymentAt(),
    })
    .from(songRequests)
    .where(and(eq(songRequests.id, requestId), eq(songRequests.venueId, stx.venueId)))
  return { minor: row?.minor ?? 0, newestAt: row?.newestAt ?? null }
}

/**
 * When the venue's release time runs out on a request still in the queue (D163, D199, D200): **the
 * later of its ask and the newest money committed to it, plus the venue's window.** The one
 * computation of it, for a song still waiting and for one the DJ already has alike.
 *
 * The ask alone was enough while a free request could hold no money. Once a later guest may pay for
 * a song asked for free (D199), the ask alone would have a guest pay at 23:20 for a song asked at
 * 22:00 and watch it swept at 23:30, ten minutes later, for a reason no screen can explain. The
 * same holds for a greeting bought on a song the DJ already has (D200), whose ask may be hours old
 * — and the release sweep takes a request by its time with no regard for whether the DJ has it
 * (`lockExpiredRequests`). So a guest's money always gets the whole window the venue set, counted
 * from their own tap — and when that money goes the time falls back to the ask-based one, which may
 * already have passed, and the song is then swept, which is the same fate it would have met had
 * nobody paid at all.
 *
 * The window's length is the venue's setting and is not touched here. Pure arithmetic over two
 * stored moments, never the clock: `make_interval(mins => n)` is `n` whole minutes.
 */
function releaseAt(request: SongRequest, money: RequestMoney, minutes: number): Date {
  const from =
    money.newestAt !== null && money.newestAt.getTime() > request.askedAt.getTime()
      ? money.newestAt
      : request.askedAt
  return new Date(from.getTime() + minutes * 60_000)
}

/**
 * Whether the guest who asked for this request asked for it **free**: the `song_supports` row they
 * hold is the fact, taken back or not, because it says what they asked for and no later guest's tap
 * rewrites it. A request whose asker's row is free while the request itself is paid is exactly a
 * song moved to the paid block by somebody else's money (D199).
 *
 * False where the row cannot be read, which is the safe answer: nothing is demoted on a guess.
 */
async function askedFree(stx: ServiceTx, request: SongRequest): Promise<boolean> {
  const [row] = await stx.tx
    .select({ isFree: songSupports.isFree })
    .from(songSupports)
    .where(
      and(
        eq(songSupports.songRequestId, request.id),
        eq(songSupports.guestSessionHash, request.guestSessionHash),
      ),
    )
  return row?.isFree ?? false
}

/**
 * A request's release window, recounted and written where it has moved (D199, D200): the one write
 * of `release_by` after the ask, shared by every path that puts money on a request or takes it off.
 * The caller holds this request's lock.
 *
 * **It never touches the kind.** The demotion back to free is `restateStandingMoney`'s and a
 * waiting song's alone (D199), and a song the DJ already has is never demoted (D166, D200) — which
 * is why the tap that buys a greeting on one calls this and not that: the money it commits is
 * `priced`, so a demotion read of it would find nothing standing and undo a move it should not see.
 */
export async function restateReleaseWindow(
  stx: ServiceTx,
  request: SongRequest,
  settings: SongSettings,
): Promise<void> {
  if (request.settledAt !== null) return
  const money = await requestMoneyOf(stx, request.id)
  const releaseBy = releaseAt(request, money, settings.releaseMinutes)
  if (request.releaseBy?.getTime() === releaseBy.getTime()) return
  await stx.tx
    .update(songRequests)
    .set({ releaseBy, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(songRequests.id, request.id))
}

/** What one guest's row behind a request says about its money, for `endedByItsMoney`. */
interface SupportMoney {
  readonly isFree: boolean
  readonly state: string | null
  readonly settledAt: Date | null
  readonly reason: string | null
}

/**
 * Whether this guest's row can no longer bring the request to the DJ: its payment is over with
 * nothing taken, or is being let go (`cancelling`). A free row never is, and neither is a payment
 * still on its way (`priced`, the open card form) or one that stands.
 */
function moneyIsOver(row: SupportMoney): boolean {
  if (row.isFree || row.state === null) return false
  if (row.state === 'cancelling') return true
  return row.settledAt !== null && !isStandingState(row.state)
}

/** The payment this guest's row names, as a second ask finds it (`paymentBehind`). */
export interface PaymentBehind {
  readonly id: string
  /** It can no longer bring the request to the DJ (`moneyIsOver`), so the guest may ask again. */
  readonly over: boolean
  /** It has reached its end: the worker owes it nothing. */
  readonly settled: boolean
}

/**
 * The payment behind this guest's row, or null for a free one. Asking again puts a new payment on the
 * row, and from then on **no row names this one** (#1233): it is found through its own
 * `song_request_id`, and it is money nobody wants, let go by the worker and never taken. A new
 * payment is the only thing a row is ever given, so a payment left behind stays so.
 *
 * The caller holds the request's night, which every write of a song payment's state takes first.
 */
export async function paymentBehind(
  stx: ServiceTx,
  support: SongSupport,
): Promise<PaymentBehind | null> {
  if (support.paymentId === null) return null
  const [row] = await stx.tx
    .select({
      id: payments.id,
      state: payments.state,
      settledAt: payments.settledAt,
      reason: payments.reason,
    })
    .from(payments)
    .where(and(eq(payments.id, support.paymentId), eq(payments.venueId, stx.venueId)))
  if (row === undefined) return null
  return {
    id: row.id,
    over: moneyIsOver({ ...row, isFree: support.isFree }),
    settled: row.settledAt !== null,
  }
}

/**
 * Whether any guest's money has been taken on this request, whoever's it was. The caller holds the
 * request's night, which every write of a song payment's state takes first.
 */
export async function moneyTakenOn(stx: ServiceTx, requestId: string): Promise<boolean> {
  const taken = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        eq(payments.songRequestId, requestId),
        isNotNull(payments.settledAt),
        inArray(payments.state, [...SONG_STANDING_PAYMENT_STATES]),
      ),
    )
    .limit(1)
  return taken.length > 0
}

const isStandingState = (state: string): boolean =>
  (SONG_STANDING_PAYMENT_STATES as readonly string[]).includes(state)

/**
 * Ends a waiting request that nobody stands behind any more, and says whether it did (D207).
 *
 * Every guest still asking for it has a payment that is over with nothing taken, so nothing is left
 * that could ever bring it to the DJ — and a live request holds its song, so left open it would keep
 * every other guest from asking for that song until the release window ran out. It ends as
 * `released` with the money's own reason, the newest of them, which is what the guest's screen
 * already reads. The Log's word for it is its own, `not_confirmed`: no release window ran out here.
 *
 * **Money taken on the request keeps it open, whoever's it was**, a guest who has since taken their
 * ask back included: the Log's line says no payment went through. No path takes money on a waiting
 * request today, so this is a promise the line can rest on rather than a case that happens.
 *
 * The caller holds the request's lock, and has already written the change that may have ended it.
 */
async function endedByItsMoney(stx: ServiceTx, request: SongRequest): Promise<boolean> {
  const asking: readonly SupportMoney[] = await stx.tx
    .select({
      isFree: songSupports.isFree,
      state: payments.state,
      settledAt: payments.settledAt,
      reason: payments.reason,
    })
    .from(songSupports)
    .leftJoin(
      payments,
      and(eq(payments.tenantId, songSupports.tenantId), eq(payments.id, songSupports.paymentId)),
    )
    .where(
      and(
        eq(songSupports.venueId, stx.venueId),
        eq(songSupports.songRequestId, request.id),
        isNull(songSupports.withdrawnAt),
      ),
    )
    .orderBy(desc(payments.updatedAt), asc(payments.id))
  // Nobody asking at all is a request taken back, and the withdrawal writes that one itself.
  if (asking.length === 0 || !asking.every(moneyIsOver)) return false
  if (await moneyTakenOn(stx, request.id)) return false

  const reason = asking[0]?.reason ?? null
  await stx.tx
    .update(songRequests)
    .set({
      status: 'released',
      reason,
      settledAt: sql`now()`,
      releaseBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    fromState: request.status,
    toState: 'not_confirmed',
    ...(reason === null ? {} : { reason }),
    details: { supporters: request.supporters },
  })
  return true
}

/**
 * What a request still waiting is after the money behind it has moved (D199, D207): ended where
 * nobody stands behind it any more; otherwise its release time recounted, and its kind put back
 * where a song another guest paid for now holds nothing. The four commands that change what stands
 * behind a waiting request call it — a guest taking their ask back (`ask.ts`), a hold let go and a
 * hold reaching `held` (`money.ts`), and the undo of a mark, whose money may have gone while the DJ
 * had the song (`queue.ts`) — and each already holds this request's lock. A song the DJ already has
 * keeps its kind and has its window recounted all the same, and is never ended here (D166, D207).
 *
 * Answers whether the request ended, so a caller never reports it as still waiting.
 *
 * **Back to free is deliberately narrow** (D199, Martin's "back to free"), and each of the three
 * conditions carries its own reason:
 *
 * - **only a song still waiting.** A song that has reached the DJ stays as it is: D166 forbids
 *   pushing a request out of that set, and the case Martin was shown was a song before the DJ
 *   played it. A settled one has left the queue altogether.
 * - **only money lost early.** A hold that simply lapses does so *at* the release time, which is
 *   when the sweep takes the whole request out of the queue — there is nothing left to demote. This
 *   is reached by a withdrawal, or by a hold the provider released or failed before then.
 * - **only a moved song.** A song asked for *as* paid that loses its money is not turned free:
 *   that would invent a free request its asker never made and spend a free slot they never used.
 *   With every card behind it gone it has ended above instead (D207).
 *
 * Demoting restores the state the song was asked in — its amount and its price row go back to a
 * free request's nothing, as the table's own check requires (`song_requests_amount`), and the
 * asker's free slot counts it again (D193). Nobody is told: the first asker reads a place number
 * while the song holds money and none when it does not, and never that another guest's money came
 * or went (D162).
 */
export async function restateStandingMoney(
  stx: ServiceTx,
  request: SongRequest,
  settings: SongSettings,
): Promise<{ readonly ended: boolean }> {
  if (request.settledAt !== null) return { ended: false }
  // A song with the DJ keeps its kind, whatever its money did: nothing a later guest does may push
  // a request out of that set (D166), and the case Martin was shown was a song still waiting. Its
  // window still moves, so the one write of it is reached from here too.
  if (request.status !== 'waiting') {
    if (request.status === 'with_dj') await restateReleaseWindow(stx, request, settings)
    return { ended: false }
  }
  // Before "back to free": a song asked for free keeps its asker's free row, so it is never ended
  // here while that guest still wants it, and is put back below instead.
  if (await endedByItsMoney(stx, request)) return { ended: true }
  const money = await requestMoneyOf(stx, request.id)
  const backToFree = money.minor <= 0 && !request.isFree && (await askedFree(stx, request))
  const releaseBy = releaseAt(request, money, settings.releaseMinutes)
  const sameTime = request.releaseBy?.getTime() === releaseBy.getTime()
  if (!backToFree && sameTime) return { ended: false }

  await stx.tx
    .update(songRequests)
    .set({
      ...(backToFree ? { isFree: true, amountMinor: 0, priceId: null } : {}),
      releaseBy,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  if (!backToFree) return { ended: false }
  // No state word: the request is waiting before this and waiting after it, and what changed is its
  // kind. The entry names the request and a code, as every song entry does (rule 3, D111).
  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    details: { backToFree: true, free: true },
  })
  return { ended: false }
}

/**
 * The songs still waiting below the awaiting-play set, in queue order. A greeting is never one of
 * them: it is its own order in its own tray, oldest first, and no place in a queue (D203). Neither
 * is a song nobody stands behind yet (`requestStands`, D207), which is what keeps an unpaid one out
 * of the DJ's set: `fillAwaitingSet` takes its songs from here and nowhere else.
 */
export async function waitingRequests(stx: ServiceTx, serviceDate: string): Promise<SongRequest[]> {
  return await stx.tx
    .select()
    .from(songRequests)
    .where(
      and(
        eq(songRequests.venueId, stx.venueId),
        eq(songRequests.serviceDate, serviceDate),
        eq(songRequests.status, 'waiting'),
        eq(songRequests.kind, 'song'),
        requestStands(),
      ),
    )
    .orderBy(...queueOrder())
}

/** How many requests sit with the DJ right now. */
export async function awaitingCount(stx: ServiceTx, serviceDate: string): Promise<number> {
  const [row] = await stx.tx
    .select({ held: sql<number>`count(*)::int` })
    .from(songAwaiting)
    .where(
      and(
        eq(songAwaiting.venueId, stx.venueId),
        eq(songAwaiting.serviceDate, serviceDate),
        isNull(songAwaiting.leftAt),
      ),
    )
  return row?.held ?? 0
}

/** Marks this request's row of the awaiting-play set as having left it, if it is in the set. */
export async function leaveAwaitingSet(stx: ServiceTx, requestId: string): Promise<void> {
  await stx.tx
    .update(songAwaiting)
    .set({ leftAt: sql`now()`, ...stx.provenance })
    .where(and(eq(songAwaiting.songRequestId, requestId), isNull(songAwaiting.leftAt)))
}

/**
 * Fills the awaiting-play set from the queue until it is as big as the venue allows (decision log
 * row 1.7: the working set fills itself, with no accept step for the DJ to tap). Called at the end
 * of every command that can change either side of it — a new request, a `song_supports` row, a hold
 * reaching `held` (which is when a paid song first stands, D207), a withdrawal, a mark, a release,
 * the sweep, a change to the set's size.
 *
 * A song may enter twice: the DJ's undo puts a marked one back in the queue. Its one row here is
 * then opened again with the place it entered at this time, rather than a second row written, which
 * the table's key would refuse — and a refusal here would undo the whole command it ends, a hold
 * just confirmed among them.
 *
 * Only songs are in it: a greeting is its own order and the DJ reads it from the greetings waiting
 * for them, never out of this set (D203). Nothing a guest typed reaches the room before the DJ has
 * seen it either way (D167's condition, decision log rows 1.13 and 1.23) — their own mark on the
 * greeting is what carries that seeing now.
 *
 * The requests it promotes are written without a lock of their own, which is safe for one reason
 * only: the caller holds this night's row (see this file's head), so no second song transaction of
 * this night is running. Taking them would also break the lock ledger's key order, because the
 * caller may already hold a request with a later id.
 */
export async function fillAwaitingSet(
  stx: ServiceTx,
  night: SongNight,
  settings: SongSettings,
): Promise<number> {
  const held = await awaitingCount(stx, night.serviceDate)
  const room = settings.awaitingSetSize - held
  if (room <= 0) return 0
  // `waitingRequests` is songs alone, so nothing a guest typed can enter the set (D203): a
  // greeting never waits here and a song never waits for one.
  const waiting = await waitingRequests(stx, night.serviceDate)
  const entering = waiting.slice(0, room)
  if (entering.length === 0) return 0
  let enteredNo = night.awaitingEntered
  for (const request of entering) {
    enteredNo += 1
    await stx.tx
      .insert(songAwaiting)
      .values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        serviceDate: night.serviceDate,
        songRequestId: request.id,
        enteredNo,
        ...stx.provenance,
      })
      .onConflictDoUpdate({
        target: [songAwaiting.tenantId, songAwaiting.songRequestId],
        set: { enteredNo, enteredAt: sql`now()`, leftAt: null, ...stx.provenance },
      })
    await stx.tx
      .update(songRequests)
      .set({ status: 'with_dj', ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(songRequests.id, request.id))
    await stx.log({
      kind: 'song_request.status',
      songRequestId: request.id,
      fromState: 'waiting',
      toState: 'with_dj',
      details: { enteredNo },
    })
  }
  await stx.tx
    .update(songNights)
    .set({ awaitingEntered: enteredNo, ...stx.provenance, updatedAt: sql`now()` })
    .where(and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, night.serviceDate)))
  return entering.length
}

/**
 * The same song's cooldown row for tonight, if it has one (D168) and the mark that wrote it still
 * stands: a mark that was undone starts no pause (D164, D209), whatever becomes of the request
 * afterwards.
 *
 * **Known limit:** the row keeps the last mark alone, so once that one is undone an earlier play is
 * not counted either. Its pause was over when the song was asked for again, so this shows only where
 * the owner has made the pause longer since: the earlier play may be inside the longer pause, and
 * the song can be asked for all the same.
 */
export async function cooldownOf(
  stx: ServiceTx,
  serviceDate: string,
  songId: string,
): Promise<typeof songCooldowns.$inferSelect | null> {
  const [found] = await stx.tx
    .select({ cooldown: songCooldowns })
    .from(songCooldowns)
    .innerJoin(
      songRequests,
      and(
        eq(songRequests.tenantId, songCooldowns.tenantId),
        eq(songRequests.id, songCooldowns.lastRequestId),
        eq(songRequests.status, 'played'),
      ),
    )
    .where(
      and(
        eq(songCooldowns.venueId, stx.venueId),
        eq(songCooldowns.serviceDate, serviceDate),
        eq(songCooldowns.songId, songId),
      ),
    )
  return found?.cooldown ?? null
}

/** Records that this song has just played, so the venue's cooldown runs from now (D168). */
export async function recordSongPlayed(
  stx: ServiceTx,
  request: Pick<SongRequest, 'id' | 'serviceDate' | 'songId'>,
): Promise<void> {
  if (request.songId === null) return
  await stx.tx
    .insert(songCooldowns)
    .values({
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      serviceDate: request.serviceDate,
      songId: request.songId,
      lastPlayedAt: sql`now()`,
      lastRequestId: request.id,
      playedCount: 1,
      ...stx.provenance,
    })
    .onConflictDoUpdate({
      target: [
        songCooldowns.tenantId,
        songCooldowns.venueId,
        songCooldowns.serviceDate,
        songCooldowns.songId,
      ],
      set: {
        lastPlayedAt: sql`now()`,
        lastRequestId: request.id,
        playedCount: sql`${songCooldowns.playedCount} + 1`,
        ...stx.provenance,
      },
    })
}

/** Restro's own record of one song, or null when the search has not recorded it yet (D173). */
export async function readSong(stx: ServiceTx, songId: string): Promise<Song | null> {
  const [row] = await stx.tx.select().from(songs).where(eq(songs.id, songId))
  return row ?? null
}
