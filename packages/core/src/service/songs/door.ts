// The door to new requests, the ninety-minute release and the night's end (ticket #521; D163,
// D168).
//
// D168 settled two things that look like one. **The DJ's door is the control**: "the venue setting
// is only the automatic stop; the DJ opens and closes requests himself during the night", and D171
// adds that this is not a permission of its own — whoever already holds the ordering pause, and
// the DJ's queue, holds the door. **There is no intake cap** (row 1.21): a night may take two
// hundred requests and play forty, and nothing stops intake by itself except the venue's automatic
// stop and the DJ's hand.
//
// What keeps that honest is D163's ninety minutes (row 1.22): "nobody waits all night on a request
// that will not arrive, because the money goes back after ninety minutes whatever the DJ does." So
// the release is a worker tick of its own, not something the night's end does — the night's end
// (row 1.13) only sweeps up whatever is still held when the music stops.
//
// A release is a release and never a refund (row 1.18): nothing was taken, so there is nothing to
// give back. Every path here ends in a status the Log can tell apart — `released` for the ninety
// minutes, `swept` for the night's end — and each one names its own reason.

import { logEntries, songNights, songRequests, songSupports } from '@restro/db'
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'

import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  fillAwaitingSet,
  leaveAwaitingSet,
  lockExpiredRequests,
  lockOpenNightRequests,
  lockSongNight,
  lockSongNightOrCreate,
  lockSongSettingsOrCreate,
  owePaymentStepsOf,
  refuse,
  type SongReason,
  type SongRequest,
} from './rows'

/**
 * The DJ's door: opened or closed by his own hand. The venue's automatic stop has its own command
 * (`autoStopSongRequests`), because it must be silent about a door already closed where a person's
 * tap on a door that will not move is worth telling him about.
 */
export interface SetSongDoorRequest {
  readonly open: boolean
}

/** A night the worker is working on: its own service day, never "today". */
export interface SongNightRequest {
  readonly serviceDate: string
}

/**
 * Opens or closes the door to new requests (D168). Opening a night that has no record writes one,
 * which is the only place a night's row is created by a person: a guest's ask never creates it, so
 * a venue that has not opened tonight takes nothing.
 */
export async function setSongDoor(
  stx: ServiceTx,
  command: SetSongDoorRequest,
): Promise<ServiceResult> {
  const night = await lockSongNightOrCreate(stx, stx.serviceDate)
  if (night.requestsOpen === command.open) return refuse('door_unchanged')
  const settings = await lockSongSettingsOrCreate(stx)
  if (command.open && !settings.requestsOn) return refuse('requests_off')

  await stx.tx
    .update(songNights)
    .set({
      requestsOpen: command.open,
      // Who last moved the door. A person did, here: the automatic stop writes null instead, and
      // that difference is how the DJ's screen can say "closed automatically" rather than name him.
      doorBy: stx.provenance.actor,
      ...(command.open
        ? {
            openedAt: sql`coalesce(${songNights.openedAt}, now())`,
            closedAt: null,
            // Opening again clears the automatic stop's own mark: the stop happened, the DJ
            // overruled it, and the night is open because a person said so (D168).
            autoStoppedAt: null,
          }
        : { closedAt: sql`now()` }),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, stx.serviceDate)))
  await stx.log({
    kind: 'songs.door',
    fromState: night.requestsOpen ? 'open' : 'closed',
    toState: command.open ? 'open' : 'closed',
    details: { byPerson: true },
  })
  // Closing the door changes nothing about what is already in the queue: those requests are owed
  // the same ninety minutes they were promised (D163).
  if (command.open) await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { requestsOpen: command.open } })
}

/**
 * The venue's automatic stop (D171: 30 minutes before the planned end by default), run by the
 * worker. **It does no arithmetic.** The venue's closing hour belongs to the worker's own schedule,
 * which already drives `hours.close_tables`, so deciding that the moment has come is the
 * scheduler's job and writing it down is this command's. Nothing here reads a clock to guess at a
 * planned end, because the night's row holds no planned end to guess from.
 *
 * D168 makes the DJ's hand the stronger of the two controls, and this is where that is kept. His
 * opening clears `auto_stopped_at`, so that mark cannot tell "never stopped" from "stopped and
 * overruled"; the Log can, because the stop's own entry (`songs.door`, `byPerson: false`) stays
 * whatever he does afterwards. A night that already holds one is refused with
 * `already_auto_stopped`, so no second sender of this command (a recovery tick, a test) can close a
 * reopened night.
 */
export async function autoStopSongRequests(
  stx: ServiceTx,
  command: SongNightRequest,
): Promise<ServiceResult> {
  const night = await lockSongNight(stx, command.serviceDate)
  if (night === null || !night.requestsOpen) {
    return accepted(null, { details: { requestsOpen: false } })
  }
  if (night.autoStoppedAt !== null) return accepted(null, { details: { autoStopped: true } })
  const [stoppedBefore] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.serviceDate, command.serviceDate),
        eq(logEntries.kind, 'songs.door'),
        sql`${logEntries.details} ->> 'byPerson' = 'false'`,
      ),
    )
    .limit(1)
  if (stoppedBefore !== undefined) return refuse('already_auto_stopped')

  await stx.tx
    .update(songNights)
    .set({
      requestsOpen: false,
      doorBy: null,
      closedAt: sql`now()`,
      autoStoppedAt: sql`now()`,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, command.serviceDate)),
    )
  await stx.log({
    kind: 'songs.door',
    fromState: 'open',
    toState: 'closed',
    details: { byPerson: false },
  })
  return accepted(null, { details: { requestsOpen: false, autoStopped: true } })
}

/**
 * The ninety-minute release (D163, row 1.22), run by the worker: every request of this night whose
 * release time has run out, whatever the DJ is doing. A request already marked is not here — a mark
 * clears `release_by` — so this never touches a song that played.
 */
export async function releaseExpiredSongRequests(
  stx: ServiceTx,
  command: SongNightRequest,
): Promise<ServiceResult> {
  const night = await lockSongNight(stx, command.serviceDate)
  if (night === null) return accepted(null, { details: { released: 0 } })
  const expired = await lockExpiredRequests(stx, command.serviceDate, await stx.dbNow())
  if (expired.length === 0) return accepted(null, { details: { released: 0 } })
  const settings = await lockSongSettingsOrCreate(stx)
  await settleRequests(stx, expired, 'released', 'not_played_in_time')
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { released: expired.length } })
}

/**
 * The night's end (decision log row 1.13): whatever is still held when the music stops is let go.
 * The ninety minutes above mean this is normally a short list, and on a night nobody closed it is
 * the backstop that leaves no guest's money frozen.
 */
export async function sweepSongNight(
  stx: ServiceTx,
  command: SongNightRequest,
): Promise<ServiceResult> {
  const night = await lockSongNight(stx, command.serviceDate)
  if (night === null) return accepted(null, { details: { swept: 0 } })
  if (night.sweptAt !== null) {
    return accepted(null, { details: { swept: night.sweptCount, already: true } })
  }
  const open = await lockOpenNightRequests(stx, command.serviceDate)
  await settleRequests(stx, open, 'swept', 'night_ended')
  // The card hash and the phone's action ids go with the night (#747, #755), on every
  // `song_supports` row and request of it: a played request's too, or the one thing that can say
  // "this card was here before" would survive on exactly the requests that succeeded. The address a
  // guest left for the provider's own payment confirmation goes out with the card hash and for the
  // same reason (#883, D189 point 8b): once the night is over nothing of Restro's needs it, and the
  // hold's own ending has normally cleared it already (`settleSongPayment`) — this reaches whatever
  // ended some other way. The guard matches a row with any of the three columns set: a free
  // `song_supports` row has no payment and so neither a card hash nor an address, but it still
  // carries the action id. Updates, never deletes. The night's lock, taken above, is the only lock
  // this needs: these rows are written under it by every command that touches them.
  await stx.tx
    .update(songSupports)
    .set({ cardHash: null, actionId: null, receiptEmail: null, ...stx.provenance })
    .where(
      and(
        eq(songSupports.venueId, stx.venueId),
        or(
          isNotNull(songSupports.cardHash),
          isNotNull(songSupports.actionId),
          isNotNull(songSupports.receiptEmail),
        ),
        inArray(
          songSupports.songRequestId,
          stx.tx
            .select({ id: songRequests.id })
            .from(songRequests)
            .where(
              and(
                eq(songRequests.venueId, stx.venueId),
                eq(songRequests.serviceDate, command.serviceDate),
              ),
            ),
        ),
      ),
    )
  await stx.tx
    .update(songRequests)
    .set({ actionId: null, ...stx.provenance })
    .where(
      and(
        eq(songRequests.venueId, stx.venueId),
        eq(songRequests.serviceDate, command.serviceDate),
        isNotNull(songRequests.actionId),
      ),
    )
  await stx.tx
    .update(songNights)
    .set({
      requestsOpen: false,
      ...(night.closedAt === null ? { closedAt: sql`now()` } : {}),
      sweptAt: sql`now()`,
      sweptCount: open.length,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(eq(songNights.venueId, stx.venueId), eq(songNights.serviceDate, command.serviceDate)),
    )
  await stx.log({
    kind: 'songs.night_end',
    toState: 'swept',
    details: { swept: open.length },
  })
  return accepted(null, { details: { swept: open.length } })
}

/** Settles these requests with one status and one reason, and owes the worker their releases. */
async function settleRequests(
  stx: ServiceTx,
  requests: readonly SongRequest[],
  status: 'released' | 'swept',
  reason: SongReason,
): Promise<void> {
  if (requests.length === 0) return
  await stx.tx
    .update(songRequests)
    .set({
      status,
      reason,
      settledAt: sql`now()`,
      releaseBy: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      inArray(
        songRequests.id,
        requests.map((request) => request.id),
      ),
    )
  for (const request of requests) {
    await leaveAwaitingSet(stx, request.id)
    await stx.log({
      kind: 'song_request.status',
      songRequestId: request.id,
      fromState: request.status,
      toState: status,
      reason,
      details: { supporters: request.supporters },
    })
    await owePaymentStepsOf(stx, request.id)
  }
}
