// The DJ's taps on the queue (ticket #521; D164, D167, D169).
//
// D164 kept the DJ's free choice inside the awaiting-play set and paid for it openly: "the system
// can no longer infer which song he just played, so each card carries *played* and *didn't play*,
// and he taps one per song." So there are two marks, not one, and the sixty-second undo of a start
// comes across from the prototype with them (`MARK_UNDO_MS`).
//
// **Played is the only road to a capture.** A play-mark sets the status and nothing else; what
// happens to each guest's money is decided by `songPaymentStep`, which answers `capture` for a
// played request and for nothing else, and not even for that while the undo window runs. That is
// why the undo is safe against a worker running at the same time: there is nothing to undo at the
// provider, because nothing has been asked of it yet.
//
// **Didn't play releases at once** (D167: "money released at once"), which is a release and never a
// refund (decision log row 1.18). It has no undo: the money is already going back, so there is
// nothing for an undo to put back. D164's undo is of a start, and only a start.
//
// **A greeting is approved or refused, with nothing in between** (D169). Refusing the words of a
// greeting tied to a song keeps the song: only the greeting's own share is left behind when the
// song's money is taken (`songCaptureMinor`). Refusing a free-standing greeting ends it, because
// the words were the whole of it.
//
// **There are two kinds of greeting and two commands for them** (D200, #1028): the asker's, which
// lives on the request, and one a backer bought on a song the DJ already has, which lives on their
// own `song_supports` row. `answerSongGreeting` serves the first and `answerBackersSongGreeting`
// the second, and neither reads the other's state — that separation is D200's rule, and one command
// taking either id is how it would be broken.

import { songRequests, songSupports } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  backingById,
  fillAwaitingSet,
  leaveAwaitingSet,
  lockRequestOnItsNight,
  lockSongSettingsOrCreate,
  MARK_UNDO_MS,
  owePaymentStepsOf,
  recordSongPlayed,
  refuse,
  requestOfBacking,
  restateStandingMoney,
  type SongReason,
} from './rows'

/** The DJ names one request, and nothing else: he is looking at its card. */
export interface MarkSongRequest {
  readonly songRequestId: string
}

/** "Didn't play", with the reason he tapped from D167's short list. */
export interface MarkNotPlayedRequest extends MarkSongRequest {
  readonly reason: SongReason
}

/** His answer to a greeting's wording (D169): approve or refuse, and nothing in between. */
export interface AnswerGreetingRequest extends MarkSongRequest {
  readonly approve: boolean
}

/**
 * The DJ's answer to a greeting a **backer** bought (D200), named by that backing's own `sb_`
 * id and never by the request's: the row is keyed by the guest's session hash, which is the whole of their
 * identity (D165) and may never reach the DJ's screen (rule 3), so this id is the only handle
 * there is.
 */
export interface AnswerBackingGreetingRequest {
  readonly songBackingId: string
  readonly approve: boolean
}

/** Marks a request played: the one command in the feature that can lead to money being taken. */
export async function markSongPlayed(
  stx: ServiceTx,
  command: MarkSongRequest,
): Promise<ServiceResult> {
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  // A repeat finds it done and says so, with the time the undo window still has to run.
  if (request.status === 'played') {
    return accepted(null, { details: { songRequestId: request.id, status: 'played' } })
  }
  if (request.settledAt !== null) return refuse('request_settled')
  // Nothing of a greeting is read before the DJ has seen its words and approved them (D167's
  // condition): a mark cannot stand in for the answer, so a greeting still waiting is refused.
  if (request.greetingState === 'waiting') return refuse('greeting_unanswered')
  const settings = await lockSongSettingsOrCreate(stx)

  await stx.tx
    .update(songRequests)
    .set({
      status: 'played',
      markedAt: sql`now()`,
      markedBy: stx.provenance.actor,
      reason: null,
      settledAt: sql`now()`,
      releaseBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  await leaveAwaitingSet(stx, request.id)
  await recordSongPlayed(stx, request)
  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    fromState: request.status,
    toState: 'played',
    details: { undoMs: MARK_UNDO_MS, supporters: request.supporters },
  })
  // The worker is told now; `songPaymentStep` holds every one of these back until the undo window
  // has run out, and the recovery tick comes back to them after it.
  await owePaymentStepsOf(stx, request.id)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, status: 'played' } })
}

/** Marks a request not played, with one reason from D167's list: the money goes back at once. */
export async function markSongNotPlayed(
  stx: ServiceTx,
  command: MarkNotPlayedRequest,
): Promise<ServiceResult> {
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  if (request.status === 'not_played') {
    return accepted(null, { details: { songRequestId: request.id, status: 'not_played' } })
  }
  if (request.settledAt !== null) return refuse('request_settled')
  const settings = await lockSongSettingsOrCreate(stx)

  await stx.tx
    .update(songRequests)
    .set({
      status: 'not_played',
      markedAt: sql`now()`,
      markedBy: stx.provenance.actor,
      reason: command.reason,
      settledAt: sql`now()`,
      releaseBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  await leaveAwaitingSet(stx, request.id)
  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    fromState: request.status,
    toState: 'not_played',
    reason: command.reason,
    details: { supporters: request.supporters },
  })
  await owePaymentStepsOf(stx, request.id)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, {
    details: { songRequestId: request.id, status: 'not_played', reason: command.reason },
  })
}

/**
 * Undoes a play-mark inside its sixty seconds (D164): the request goes back to the DJ's set and no
 * money has moved, because `songPaymentStep` holds a capture back for exactly this long. Only a
 * play-mark can be undone — "didn't play" released the money at once (D167), so there is nothing
 * for an undo to put back.
 */
export async function undoSongMark(
  stx: ServiceTx,
  command: MarkSongRequest,
): Promise<ServiceResult> {
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  if (request.status !== 'played' || request.markedAt === null) return refuse('not_marked')
  const now = await stx.dbNow()
  if (now.getTime() - request.markedAt.getTime() >= MARK_UNDO_MS) {
    return refuse('undo_window_closed')
  }
  const settings = await lockSongSettingsOrCreate(stx)

  await stx.tx
    .update(songRequests)
    .set({
      status: 'waiting',
      markedAt: null,
      markedBy: null,
      reason: null,
      settledAt: null,
      releaseBy: sql`${request.askedAt}::timestamptz + make_interval(mins => ${settings.releaseMinutes})`,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    fromState: 'played',
    toState: 'waiting',
    details: { undone: true },
  })
  // The ask-based time above is the floor; a song waiting again with money standing on it counts
  // from the newest of that money instead (D199), which is the one place that rule is written, so
  // the two cannot drift apart. The row as it now stands is what it is asked about — the update
  // above has already put it back to waiting. Ordinarily it only moves the time: a hold still
  // stands through the undo window (`songPaymentStep` answers `wait`). Where the money had gone
  // before the mark, a song a later guest had paid for goes back to the free block as it would have
  // the moment that money went, and the fill below takes it back to the DJ all the same.
  await restateStandingMoney(stx, { ...request, status: 'waiting', settledAt: null }, settings)
  // The set takes it back at once, which is what the DJ expects to see after a mis-tap.
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, status: 'waiting' } })
}

/**
 * Answers a greeting's wording (D169). Approving lets the request into the awaiting-play set; a
 * refusal says "change the wording and send it again", which the guest does from his own side —
 * there is no revision loop and no DJ typing to a stranger.
 */
export async function answerSongGreeting(
  stx: ServiceTx,
  command: AnswerGreetingRequest,
): Promise<ServiceResult> {
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  if (request.greetingText === null || request.greetingState === null) return refuse('no_greeting')
  if (request.greetingState !== 'waiting') {
    if (request.greetingState === (command.approve ? 'approved' : 'refused')) {
      return accepted(null, {
        details: { songRequestId: request.id, greetingState: request.greetingState },
      })
    }
    return refuse('greeting_answered')
  }
  if (request.settledAt !== null) return refuse('request_settled')
  const settings = await lockSongSettingsOrCreate(stx)
  const greetingState = command.approve ? 'approved' : 'refused'
  // A free-standing greeting refused is the end of it: the words were the whole request. A tied one
  // refused keeps its song, which still plays and still pays its own price (D169).
  const endsTheRequest = !command.approve && request.kind === 'greeting'

  await stx.tx
    .update(songRequests)
    .set({
      greetingState,
      greetingBy: stx.provenance.actor,
      greetingAt: sql`now()`,
      ...(endsTheRequest
        ? {
            status: 'refused',
            reason: 'greeting_refused' satisfies SongReason,
            settledAt: sql`now()`,
            releaseBy: null,
          }
        : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  if (endsTheRequest) await leaveAwaitingSet(stx, request.id)
  // The words themselves are never in the Log (rule 3, D111): the state and the id, nothing else.
  await stx.log({
    kind: 'song_request.greeting',
    songRequestId: request.id,
    fromState: 'waiting',
    toState: greetingState,
    details: { requestKind: request.kind },
  })
  if (endsTheRequest) {
    await stx.log({
      kind: 'song_request.status',
      songRequestId: request.id,
      fromState: request.status,
      toState: 'refused',
      reason: 'greeting_refused',
      details: { supporters: request.supporters },
    })
  }
  // A refused greeting on a song changes what the capture will take, so the worker is told either
  // way: it holds the step until the song is marked (`songPaymentStep`).
  if (!command.approve) await owePaymentStepsOf(stx, request.id)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, greetingState } })
}

/**
 * Answers a greeting of a **backer's own** (D200): a guest who taps to back a song the DJ already
 * has pays nothing for the song and may buy a greeting to go with it, and those words live on
 * their own `song_supports` row. Until this command there was nothing that could write that row's
 * state, so the offer D200 made sold nothing: the hold was always released and the words never
 * reached the room (#1028).
 *
 * **It is a command of its own, and `answerSongGreeting` is left exactly as it was.** D200's rule
 * is that the two greeting states are never read for each other — the asker's being refused must
 * not reduce a backer's hold, nor the reverse — and one command serving both ids is how that rule
 * gets broken. So this one writes `song_supports` and nothing else, and the request's own greeting
 * is not read here at all.
 *
 * **Nothing of the song moves.** A backer's greeting gates nothing: the song was already with the
 * DJ when the words arrived, it may be played with them still unread, and a refusal leaves it in
 * the DJ's set. So there is no fill of the awaiting-play set and no status to write — only the
 * answer,
 * and the worker told to look at this guest's own hold again.
 */
export async function answerBackersSongGreeting(
  stx: ServiceTx,
  command: AnswerBackingGreetingRequest,
): Promise<ServiceResult> {
  // The request first, so the night's row and then the request are locked in the fixed order
  // (`lock-order.ts`); the backing is read under them, as the capture path reads one.
  const requestId = await requestOfBacking(stx, command.songBackingId)
  if (requestId === null) return refuse('backing_missing')
  const locked = await lockRequestOnItsNight(stx, requestId)
  if ('refusal' in locked) return refuse('backing_missing')
  const { request } = locked
  const backing = await backingById(stx, command.songBackingId)
  if (backing === null) return refuse('backing_missing')
  if (backing.greetingText === null || backing.greetingState === null) {
    return refuse('backing_no_greeting')
  }
  if (backing.greetingState !== 'waiting') {
    // The same answer again finds it done and says so; the opposite one is refused, because a
    // greeting is answered once and there is no revision loop (D169).
    if (backing.greetingState === (command.approve ? 'approved' : 'refused')) {
      return accepted(null, {
        details: { songBackingId: backing.id, greetingState: backing.greetingState },
      })
    }
    return refuse('greeting_answered')
  }
  if (request.settledAt !== null) return refuse('request_settled')
  const greetingState = command.approve ? 'approved' : 'refused'

  await stx.tx
    .update(songSupports)
    .set({
      greetingState,
      greetingBy: stx.provenance.actor,
      greetingAt: sql`now()`,
      ...stx.provenance,
    })
    .where(and(eq(songSupports.tenantId, stx.tenantId), eq(songSupports.id, backing.id)))
  // The words themselves are never in the Log (rule 3, D111), and nor is the guest: the backing's
  // own id, the request it is on and the state, and nothing else (D189 point 8).
  await stx.log({
    kind: 'song_support.greeting',
    songRequestId: request.id,
    ...(backing.paymentId === null ? {} : { paymentId: backing.paymentId }),
    fromState: 'waiting',
    toState: greetingState,
    details: { backingId: backing.id },
  })
  // Only this guest's own hold is affected, so only their payment is handed back to the worker: a
  // refusal of these words cannot change what anybody else's hold owes (D200). The worker holds the
  // step until the song is marked, as it does for every other hold of a song with the DJ.
  if (!command.approve && backing.paymentId !== null) stx.owePaymentStep(backing.paymentId)
  return accepted(null, { details: { songBackingId: backing.id, greetingState } })
}
