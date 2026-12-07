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
// the settings and door commands call, and the awaiting-play fill, which is a write of its own.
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
import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'

import { subtractMinor } from '../../money'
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
  /** The venue does not allow free requests (D171: off wherever a price is set). */
  'free_not_allowed',
  /** This guest already has as many free requests waiting as the venue allows (D193). */
  'free_limit_reached',
  /** The venue takes no greeting of this kind (D169: each is switchable on its own). */
  'greetings_off',
  /** The venue has set no price for a greeting of this kind, so none can be taken (D169). */
  'no_greeting_price',
  /**
   * The greeting would be free, and the venue has not given this kind away: each kind has its own
   * no-charge switch, off by default (D196 on D169). Not `no_greeting_price`, because no price is
   * what is missing — the request itself is free, so there is no price for the greeting to ride on.
   * The guest's screen says what `greetings_off` says, since for them the outcome is the same: this
   * venue takes no greeting they could have, and the song is still theirs to ask for.
   */
  'free_greeting_not_allowed',
  /** Restro holds no such song: the search records it before a request may name it (D173). */
  'song_missing',
  /** This venue has no such request tonight. */
  'request_missing',
  /** The request is finished: nothing moves it any more. */
  'request_settled',
  /** The same song was played too recently (D168: the venue's same-song cooldown). */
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
  /** The request carries no greeting, so there is nothing to approve or refuse. */
  'no_greeting',
  /** The greeting has already been answered (D169: approve or refuse, and no revision loop). */
  'greeting_answered',
  /** The greeting's words have not been through the DJ's eyes, so nothing of it can be read (D167). */
  'greeting_unanswered',
  /**
   * A refused tied greeting is sent again only while its song waits in the queue: once it is with the
   * DJ, a re-send would pull it out of his set and keep it unplayable (D185 part 1).
   */
  'greeting_with_dj',
  /** The one re-send of a refused greeting is already taken; the second refusal is final (D185 part 3). */
  'greeting_resend_used',
  /** The request has no play-mark to undo. */
  'not_marked',
  /** The sixty seconds to undo the play-mark have passed (D164, row 1.20). */
  'undo_window_closed',
  /** The venue has no such payment of this request. */
  'support_payment_missing',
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
 * everywhere. Nothing of a guest's money is taken while it runs.
 */
export const MARK_UNDO_MS = 60_000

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
  /** The greeting's wording was refused (D169: "change the wording and send it again"). */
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

/** Locks the live request for this song tonight, if the night has one (D166). */
export async function lockLiveRequestForSong(
  stx: ServiceTx,
  serviceDate: string,
  songId: string,
): Promise<SongRequest | null> {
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
  return found === undefined ? null : await lockSongRequest(stx, found.id)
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
 * Every other outcome — not played, withdrawn, a free-standing greeting refused, the ninety-minute
 * release, the night's sweep — is `release`, which is a release and never a refund (decision log
 * row 1.18): nothing was taken, so there is nothing to give back.
 *
 * A guest who took their own ask back is let go whatever the request does afterwards, so one
 * guest leaving never costs the others their place (D166).
 */
export function songPaymentStep(
  request: Pick<SongRequest, 'status' | 'markedAt' | 'greetingState'>,
  support: Pick<SongSupport, 'withdrawnAt' | 'amountMinor' | 'greetingMinor'>,
  now: Date,
): 'capture' | 'release' | 'wait' {
  if (support.withdrawnAt !== null) return 'release'
  if (request.status === 'played') {
    if (request.markedAt === null) return 'wait'
    if (now.getTime() - request.markedAt.getTime() < MARK_UNDO_MS) return 'wait'
    return songCaptureMinor(request, support) > 0 ? 'capture' : 'release'
  }
  if (request.status === 'waiting' || request.status === 'with_dj') return 'wait'
  return 'release'
}

/**
 * How much of one guest's hold is taken when the song plays. The whole of it, except where the
 * DJ refused a greeting tied to the song (D169: "Refusing a greeting keeps the song. Only the
 * greeting's money is released"): then the greeting's own share stays behind and the song's price
 * alone is taken. A free-standing greeting refused has no song under it, so nothing is left to take
 * and the hold goes back whole.
 */
export function songCaptureMinor(
  request: Pick<SongRequest, 'greetingState'>,
  support: Pick<SongSupport, 'amountMinor' | 'greetingMinor'>,
): number {
  if (request.greetingState !== 'refused') return support.amountMinor
  // Rule 8: minor units are subtracted through the money module, which refuses a difference that
  // would be negative. The table's own check already keeps a greeting inside its hold
  // (`song_supports_greeting_minor`), so this throws only where that check was bypassed.
  return subtractMinor(support.amountMinor, support.greetingMinor)
}

/** Owes the worker a step on every payment of this request that is not settled yet. */
export async function owePaymentStepsOf(stx: ServiceTx, requestId: string): Promise<void> {
  const rows = await stx.tx
    .select({ id: payments.id })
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
 * The order the queue is read in (D193, decision log row 1.10a point 2), as four keys:
 *
 * 1. paid before free (D162: a free request is queued behind the paid); this key comes first so
 *    the two blocks never interleave;
 * 2. the most money standing on the request (D193, #946). It is `0` on every free request, so it
 *    is flat across the free block and orders the paid block only;
 * 3. the most real guests (D193, the count of D166). It is `0` on every paid request, so it is flat
 *    across the paid block and orders the free block only: a paid tie is never broken by the count,
 *    only by the earlier ask (two guests at 10 lv hold what one guest at 20 lv holds after a price
 *    change);
 * 4. the earliest ask, which breaks every remaining tie in both blocks.
 *
 * So among paid requests the order is the total standing amount, and among free requests the
 * number of standing guests (D193: nothing is paid on a free song, so the guests who asked for
 * it are the only sign of interest), with `is_free` first and the earlier ask breaking a tie in
 * both. Computed on every read, so the order is a fact about the rows and never a number
 * somebody has to keep in step; each key is a correlated primary-key range scan.
 */
export function queueOrder() {
  return [
    asc(songRequests.isFree),
    desc(sql`case when ${songRequests.isFree} then 0 else ${standingAmount()} end`),
    desc(sql`case when ${songRequests.isFree} then ${realSupporters()} else 0 end`),
    asc(songRequests.askedAt),
  ]
}

/**
 * The songs still waiting below the awaiting-play set, in queue order. A free-standing greeting is
 * never one of them: it runs on its own list, oldest first, and is not a place in a queue (D169).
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
 * of every command that can change either side of it — a new request, a `song_supports` row, a
 * withdrawal, a mark, a greeting answered, a release, the sweep, a change to the set's size.
 *
 * A greeting nobody has approved yet never enters the set: nothing a guest typed is shown in the
 * room before the DJ has seen it (D167's condition, decision log rows 1.13 and 1.23). A tied
 * greeting's song waits with it, because one mark covers both (D169).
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
  const waiting = (await waitingRequests(stx, night.serviceDate)).filter(
    // Only a greeting still waiting for his eyes keeps a request out: a refused one leaves its song
    // standing (D169: "refusing a greeting keeps the song"), and the song takes its place.
    (request) => request.greetingState !== 'waiting',
  )
  const entering = waiting.slice(0, room)
  if (entering.length === 0) return 0
  let enteredNo = night.awaitingEntered
  for (const request of entering) {
    enteredNo += 1
    await stx.tx.insert(songAwaiting).values({
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      serviceDate: night.serviceDate,
      songRequestId: request.id,
      enteredNo,
      ...stx.provenance,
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

/** The same song's cooldown row for tonight, if it has one (D168). */
export async function cooldownOf(
  stx: ServiceTx,
  serviceDate: string,
  songId: string,
): Promise<typeof songCooldowns.$inferSelect | null> {
  const [row] = await stx.tx
    .select()
    .from(songCooldowns)
    .where(
      and(
        eq(songCooldowns.venueId, stx.venueId),
        eq(songCooldowns.serviceDate, serviceDate),
        eq(songCooldowns.songId, songId),
      ),
    )
  return row ?? null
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
