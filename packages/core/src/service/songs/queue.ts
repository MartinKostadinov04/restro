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

import { songRequests } from '@restro/db'
import { eq, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  fillAwaitingSet,
  leaveAwaitingSet,
  lockRequestOnItsNight,
  lockSongSettingsOrCreate,
  MARK_UNDO_MS,
  owePaymentStepsOf,
  recordSongPlayed,
  refuse,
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
