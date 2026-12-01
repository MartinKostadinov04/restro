// What a guest's phone does: ask for a song or a greeting, support one somebody else already asked
// for, and take his own support back (ticket #521; D162, D163, D165, D166, D169, D170).
//
// Three things in here are the shape of the whole feature, and each is a decision, not a choice of
// mine:
//
// - **A second ask for the same song is a support, not a second request** (D166). One song has one
//   live request a night (`song_requests_live_song_unique`), and each supporter is his own row with
//   his own payment (decision log row 1.10a: "payments as their own rows, plural, from the first
//   commit"). So `ask` falls through to `support` when the night already holds that song, and the
//   price is never multiplied into one bigger number.
// - **A request carries no table** (D170, decision log row 1.8), although the session does know
//   one. The venue arrives with the menu page the guest already has; nothing here reads a table, a
//   sitting or a bill, and the write-target guard fails the build if it ever does.
// - **Identity is D121's guest session and nothing else** (D165, row 1.14). Only the sha-256 of the
//   cookie is stored, never the cookie: a stolen hash reads nothing, and an invented one matches no
//   row. There is no account, no profile and no name the guest did not type (D162).
//
// No provider is called from here (rule 7, D127): a paid request writes its payment row in state
// `priced` and owes the worker the hold (`stx.owePaymentStep`).

import { payments, songRequests, songSupports } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import { newId } from '../../ids'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  cooldownOf,
  currentSongPrice,
  fillAwaitingSet,
  leaveAwaitingSet,
  lockLiveRequestForSong,
  lockRequestOnItsNight,
  lockSongNight,
  readSong,
  readSongSettings,
  refuse,
  type SongNight,
  type SongPrice,
  type SongRequest,
  type SongSettings,
  songPaymentAccountOf,
  supportOf,
  supportsOf,
} from './rows'

/** What a guest's phone sends to ask for a song or a greeting. */
export interface AskSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songId?: string
  readonly greetingText?: string
  readonly guestName?: string | null
  readonly free?: boolean
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as a
   * booking's prepayment takes one. The handle itself is the page's secret, given to it once and
   * never stored; only this hash reaches us. Null on a free request, which opens no payment.
   */
  readonly handleHash?: string | null
}

/** What a guest's phone sends to support a request somebody else asked for. */
export interface SupportSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly guestName?: string | null
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as a
   * booking's prepayment takes one. The handle itself is the page's secret, given to it once and
   * never stored; only this hash reaches us. Null on a free request, which opens no payment.
   */
  readonly handleHash?: string | null
}

/** What a guest's phone sends to take his own support back. */
export interface WithdrawSongRequest {
  readonly sessionHash: string
  readonly songRequestId: string
}

/**
 * Asks for a song, or for a greeting (D169's two kinds: tied to a song, or free-standing). A repeat
 * of the same tap answers with the request it already made, which is what makes a lost answer on a
 * phone harmless: the action id is unique on the row.
 */
export async function askSongRequest(
  stx: ServiceTx,
  command: AskSongRequest,
): Promise<ServiceResult> {
  const repeat = await requestOfAction(stx, command.actionId)
  if (repeat !== null) {
    // `repeated` says this answer wrote nothing: no second request, and no payment row, so the
    // door above it knows not to hand out a payment handle that would name nothing (#528).
    return accepted(command.actionId, {
      details: { songRequestId: repeat.id, status: repeat.status, repeated: true },
    })
  }
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const night = await lockSongNight(stx, stx.serviceDate)
  if (night === null || !night.requestsOpen) return refuse('requests_closed')

  const kind = command.songId === undefined ? 'greeting' : 'song'
  const hasGreeting = command.greetingText !== undefined
  if (kind === 'greeting' && !hasGreeting) return refuse('invalid_command')
  if (hasGreeting) {
    const allowed = kind === 'song' ? settings.tiedGreetingsOn : settings.freeStandingGreetingsOn
    if (!allowed) return refuse('greetings_off')
  }

  // The song already asked for tonight: this guest supports it instead (D166). His greeting cannot
  // ride on somebody else's song, because a tied greeting is read with the song it is tied to and
  // one mark covers both (D169) — he sends a free-standing one if he wants words of his own.
  if (command.songId !== undefined) {
    const song = await readSong(stx, command.songId)
    if (song === null) return refuse('song_missing')
    const live = await lockLiveRequestForSong(stx, stx.serviceDate, command.songId)
    if (live !== null) {
      if (hasGreeting) return refuse('already_supporting')
      return await addSupport(stx, night, settings, live, {
        actionId: command.actionId,
        sessionHash: command.sessionHash,
        guestName: command.guestName ?? null,
        handleHash: command.handleHash ?? null,
      })
    }
    const cooldownRefusal = await sameSongTooSoon(stx, settings, command.songId)
    if (cooldownRefusal !== null) return refuse(cooldownRefusal)
  }

  const price = await currentSongPrice(stx)
  const free = command.free === true
  if (free && !settings.freeRequestsOn) return refuse('free_not_allowed')
  if (!free) {
    if (price === null) return refuse('no_price')
    if (hasGreeting && greetingMinorOf(price, kind) === null) return refuse('no_greeting_price')
  }

  const requestId = newId('sq')
  const requestMinor = free || price === null ? 0 : requestPriceOf(price, kind)
  const greetingMinor =
    free || price === null || !hasGreeting ? 0 : (greetingMinorOf(price, kind) ?? 0)
  // A free-standing greeting is priced by the greeting alone: there is no song under it (D169).
  const amountMinor = kind === 'greeting' ? greetingMinor : requestMinor + greetingMinor
  const currency = price?.currency ?? stx.venue.currency
  if (!free && amountMinor <= 0) return refuse('no_price')

  await stx.tx.insert(songRequests).values({
    id: requestId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    songId: command.songId ?? null,
    guestSessionHash: command.sessionHash,
    guestName: settings.showGuestNames ? (command.guestName ?? null) : null,
    greetingText: command.greetingText ?? null,
    // A greeting waits for the DJ's eyes before anything of it reaches the room (D167's condition).
    greetingState: hasGreeting ? 'waiting' : null,
    status: 'waiting',
    actionId: command.actionId,
    isFree: free,
    // What *one* supporter pays: the request's own price, which a second supporter pays again.
    amountMinor: kind === 'greeting' ? greetingMinor : requestMinor,
    currency,
    priceId: free ? null : (price?.id ?? null),
    supporters: 1,
    // The ninety-minute release counts from the ask, whatever happens after it (D163).
    releaseBy: free ? null : releaseDeadline(settings),
    ...stx.provenance,
  })

  if (!free && (command.handleHash === undefined || command.handleHash === null)) {
    return refuse('no_payment_handle')
  }
  const paymentId =
    free || command.handleHash === undefined || command.handleHash === null
      ? null
      : await openSongPayment(stx, {
          songRequestId: requestId,
          actionId: command.actionId,
          amountMinor,
          currency,
          handleHash: command.handleHash,
        })
  if (!free && paymentId === null) return refuse('paying_unavailable')

  await stx.tx.insert(songSupports).values({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    songRequestId: requestId,
    guestSessionHash: command.sessionHash,
    guestName: settings.showGuestNames ? (command.guestName ?? null) : null,
    paymentId,
    isFree: free,
    amountMinor: free ? 0 : amountMinor,
    greetingMinor: free ? 0 : greetingMinor,
    ...stx.provenance,
  })

  await stx.log({
    kind: 'song_request.asked',
    songRequestId: requestId,
    ...(paymentId === null ? {} : { paymentId }),
    toState: 'waiting',
    details: {
      requestKind: kind,
      greeting: hasGreeting,
      free,
      amountMinor,
      greetingMinor,
      currency,
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  await fillAwaitingSet(stx, night, settings)
  return accepted(command.actionId, {
    details: { songRequestId: requestId, free, amountMinor, currency },
  })
}

/** Supports a request somebody else asked for: this guest's own row and his own payment (D166). */
export async function supportSongRequest(
  stx: ServiceTx,
  command: SupportSongRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  // Only a song is supported (D166): a greeting has no queue place to stand behind, so a crafted
  // command carrying one is refused here, before any money is held (#748). It is checked ahead of
  // the door because the kind is what this request is and the door is only what the night is doing.
  if (locked.request.kind !== 'song') return refuse('not_supportable')
  if (!locked.night.requestsOpen) return refuse('requests_closed')
  return await addSupport(stx, locked.night, settings, locked.request, {
    actionId: command.actionId,
    sessionHash: command.sessionHash,
    guestName: command.guestName ?? null,
    handleHash: command.handleHash ?? null,
  })
}

/**
 * Takes this guest's own support back (D163, row 1.15: while the request is still waiting, never
 * once it has reached the DJ). The others' supports stand; a request nobody supports any more is
 * withdrawn as a whole and leaves the queue.
 */
export async function withdrawSongRequest(
  stx: ServiceTx,
  command: WithdrawSongRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  if (request.settledAt !== null) return refuse('request_settled')
  if (request.status !== 'waiting') return refuse('already_with_dj')
  const support = await supportOf(stx, request.id, command.sessionHash)
  if (support === null || support.withdrawnAt !== null) return refuse('not_supporting')

  await stx.tx
    .update(songSupports)
    .set({ withdrawnAt: sql`now()`, ...stx.provenance })
    .where(
      and(
        eq(songSupports.songRequestId, request.id),
        eq(songSupports.guestSessionHash, command.sessionHash),
      ),
    )
  const left = (await supportsOf(stx, request.id)).length
  const gone = left === 0
  await stx.tx
    .update(songRequests)
    .set({
      supporters: Math.max(left, 1),
      ...(gone
        ? {
            status: 'withdrawn',
            reason: 'guest_withdrew',
            settledAt: sql`now()`,
            releaseBy: null,
          }
        : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  if (gone) await leaveAwaitingSet(stx, request.id)

  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    ...(support.paymentId === null ? {} : { paymentId: support.paymentId }),
    fromState: request.status,
    // One supporter leaving is not the request leaving: the entry says which happened.
    toState: gone ? 'withdrawn' : 'support_withdrawn',
    reason: 'guest_withdrew',
    details: { supporters: left },
  })
  // His money goes back whatever the request does next (`songPaymentStep`): a release, never a
  // refund, because nothing of it was ever taken (decision log row 1.18).
  if (support.paymentId !== null) stx.owePaymentStep(support.paymentId)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, supporters: left } })
}

// ---------------------------------------------------------------------------------------------

/** Adds one guest's support to a request that is still open, with his own payment row (D166). */
async function addSupport(
  stx: ServiceTx,
  night: SongNight,
  settings: SongSettings,
  request: SongRequest,
  guest: {
    readonly actionId: string
    readonly sessionHash: string
    readonly guestName: string | null
    readonly handleHash?: string | null
  },
): Promise<ServiceResult> {
  if (request.settledAt !== null) return refuse('request_settled')
  const repeat = await requestOfAction(stx, guest.actionId)
  if (repeat !== null) {
    // The same tap again: his support and his payment were written the first time, so this answer
    // wrote nothing and owns no new handle (#528; see `madeAPayment` in `guest.ts`).
    return accepted(guest.actionId, {
      details: { songRequestId: repeat.id, supported: true, repeated: true },
    })
  }
  const existing = await supportOf(stx, request.id, guest.sessionHash)
  if (existing !== null && existing.withdrawnAt === null) return refuse('already_supporting')

  const name = settings.showGuestNames ? guest.guestName : null
  if (!request.isFree && (guest.handleHash === undefined || guest.handleHash === null)) {
    return refuse('no_payment_handle')
  }
  const paymentId =
    request.isFree || guest.handleHash === undefined || guest.handleHash === null
      ? null
      : await openSongPayment(stx, {
          songRequestId: request.id,
          actionId: guest.actionId,
          amountMinor: request.amountMinor,
          currency: request.currency,
          handleHash: guest.handleHash,
        })
  if (!request.isFree && paymentId === null) return refuse('paying_unavailable')

  // The same guest supporting again after taking his support back keeps his one row (D166 counts
  // distinct guests, so a row per guest is the fact the count is read from).
  await stx.tx
    .insert(songSupports)
    .values({
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      songRequestId: request.id,
      guestSessionHash: guest.sessionHash,
      guestName: name,
      paymentId,
      isFree: request.isFree,
      amountMinor: request.isFree ? 0 : request.amountMinor,
      // A supporter never adds words: a tied greeting is the asker's and rides on his own row.
      greetingMinor: 0,
      ...stx.provenance,
    })
    .onConflictDoUpdate({
      target: [songSupports.tenantId, songSupports.songRequestId, songSupports.guestSessionHash],
      set: {
        guestName: name,
        paymentId,
        isFree: request.isFree,
        amountMinor: request.isFree ? 0 : request.amountMinor,
        greetingMinor: 0,
        supportedAt: sql`now()`,
        withdrawnAt: null,
        ...stx.provenance,
      },
    })

  const supporters = (await supportsOf(stx, request.id)).length
  await stx.tx
    .update(songRequests)
    .set({ supporters, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(songRequests.id, request.id))
  await stx.log({
    kind: 'song_request.supported',
    songRequestId: request.id,
    ...(paymentId === null ? {} : { paymentId }),
    details: {
      supporters,
      free: request.isFree,
      amountMinor: request.isFree ? 0 : request.amountMinor,
      currency: request.currency,
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  await fillAwaitingSet(stx, night, settings)
  return accepted(guest.actionId, {
    // `free` says whether a payment was opened at all, which is what decides whether the door above
    // hands this guest a payment handle (#528): a free request's support opens none.
    details: { songRequestId: request.id, supporters, supported: true, free: request.isFree },
  })
}

/**
 * Writes one supporter's payment row, held until the song plays (D163), and leaves the provider
 * call to the worker. Null when the venue cannot take a payment now (D125): no request is taken on
 * a venue whose paying is paused, rather than one taken with nothing behind it.
 */
async function openSongPayment(
  stx: ServiceTx,
  support: {
    readonly songRequestId: string
    readonly actionId: string
    readonly amountMinor: number
    readonly currency: string
    readonly handleHash: string
  },
): Promise<string | null> {
  const account = await songPaymentAccountOf(stx.tx, stx.venueId)
  if (account === null) return null
  const paymentId = newId('py')
  await stx.tx.insert(payments).values({
    id: paymentId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    tableId: null,
    sittingId: null,
    reservationId: null,
    songRequestId: support.songRequestId,
    serviceDate: stx.serviceDate,
    kind: 'song_request',
    state: 'priced',
    // The page's own secret for its card form, hashed (D127 2.2). One handle per payment row, so
    // two supporters of one song hold two handles and neither can reach the other's money.
    handleHash: support.handleHash,
    actionId: support.actionId,
    amountMinor: support.amountMinor,
    currency: support.currency,
    providerKind: account.providerKind,
    ...stx.provenance,
  })
  return paymentId
}

/** The request this tap already made, if it made one: the action id is unique on the row. */
async function requestOfAction(
  stx: ServiceTx,
  actionId: string,
): Promise<{ readonly id: string; readonly status: string } | null> {
  const [row] = await stx.tx
    .select({ id: songRequests.id, status: songRequests.status })
    .from(songRequests)
    .where(and(eq(songRequests.venueId, stx.venueId), eq(songRequests.actionId, actionId)))
  if (row !== undefined) return row
  const [support] = await stx.tx
    .select({ id: songSupports.songRequestId })
    .from(songSupports)
    .innerJoin(
      payments,
      and(eq(payments.tenantId, songSupports.tenantId), eq(payments.id, songSupports.paymentId)),
    )
    .where(and(eq(payments.venueId, stx.venueId), eq(payments.actionId, actionId)))
  return support === undefined ? null : { id: support.id, status: 'supported' }
}

/** What one supporter pays for the request itself: a song's price, or nothing for a greeting. */
function requestPriceOf(price: SongPrice, kind: 'song' | 'greeting'): number {
  return kind === 'song' ? price.requestMinor : 0
}

/** The price of a greeting of this kind, or null when the venue has set none (D169, D171). */
function greetingMinorOf(price: SongPrice, kind: 'song' | 'greeting'): number | null {
  return kind === 'song' ? price.tiedGreetingMinor : price.freeGreetingMinor
}

/** When the venue's release time runs out on this request, by the database's clock (D163). */
function releaseDeadline(settings: SongSettings) {
  return sql`now() + make_interval(mins => ${settings.releaseMinutes})`
}

/**
 * The venue's same-song cooldown (D168, D171: 30 minutes by default). 0 minutes turns it off, which
 * is a venue's choice and not a default.
 */
async function sameSongTooSoon(
  stx: ServiceTx,
  settings: SongSettings,
  songId: string,
): Promise<'song_on_cooldown' | null> {
  if (settings.sameSongMinutes <= 0) return null
  const cooldown = await cooldownOf(stx, stx.serviceDate, songId)
  if (cooldown === null || cooldown.lastPlayedAt === null) return null
  const since = stx.now.getTime() - cooldown.lastPlayedAt.getTime()
  return since < settings.sameSongMinutes * 60_000 ? 'song_on_cooldown' : null
}
