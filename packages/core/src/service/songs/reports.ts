// A guest's report on his own song request, and the staff reply that closes it (ticket #530; row
// 1.18, D120, D122 §9).
//
// **Where a report lives.** In the alert path that already exists, and nowhere new: one `alerts`
// row of kind `song_report` per request, with the request as its subject. The row is what staff
// see in the alert list, what the worker delivers (push and the venue's group), and what keeps the
// guest's reason, the action id that makes a repeated tap the same report, and the reply that
// closed it. Its kind closes by an answer only (`closesByAnswer`), so neither Done nor the day's
// close can end it without a reply.
//
// **One report per request.** Only the guest who asked a request may report it (his session is the
// request's own), so "one report per request per guest" is one alert per request: while it is open
// and after it is closed, a second one is refused `report_open`. A repeat of the same tap (the same
// action id) answers with the report it already made and writes nothing.
//
// **The Log** gets `song_request.report` for each step (filed, reviewing, closed), naming the
// request, so the person answering reads it beside that request's `song_request.money` lines. It
// carries codes only: a reason's code and a state, never the reply's words.
//
// **Nothing here promises a time.** The reply carries no deadline and no estimate; a report has no
// field for either (row 1.18).
//
// **The queue file is untouched.** A report writes no `song_requests`, `song_supports` or
// `song_awaiting` row, which is everything the published queue file reads (`queue-file.ts`), so no
// job is owed to the worker.
//
// Locks, in the fixed order (`lock-order.ts`): the alert, then the night and the request.

import { alerts } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'

import { newId } from '../../ids'
import { SONG_REPORT_REPLY_MAX, type SongReportReason } from '../../song-report'
import { alertPermission, SONG_REPORT_KIND } from '../alert-rules'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import { lockRequestOnItsNight, refuse, type SongRequest } from './rows'

/** What a guest's phone sends to report his own request. */
export interface ReportSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly reason: SongReportReason
}

/** What staff send to look at a report, or to close it with a written reply. */
export interface ReplySongReport {
  readonly alertId: string
  readonly state: 'reviewing' | 'closed'
  readonly reply?: string | undefined
}

/**
 * The alert row's own key in the lock ledger. One per request, so two taps on one request meet
 * here; alerts rank before the night and the request in the fixed order.
 */
const reportLockKey = (songRequestId: string) => `${SONG_REPORT_KIND}:${songRequestId}`

/** True when this reason cannot be a fact about this request (the screen never offers it). */
function reasonCannotApply(request: SongRequest, reason: SongReportReason): boolean {
  // A greeting on its own has no song to have not played.
  if (reason === 'song' && request.kind === 'greeting') return true
  // A free request took no money, so none can have been taken wrongly.
  if (reason === 'money' && request.isFree) return true
  // There is no greeting on this request to have been read wrong or not at all.
  if (reason === 'greeting' && request.greetingText === null) return true
  return false
}

/** Files a report on the guest's own request. */
export async function reportSongRequest(
  stx: ServiceTx,
  command: ReportSongRequest,
): Promise<ServiceResult> {
  stx.rows.claim('alert', [reportLockKey(command.songRequestId)])
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { request } = locked
  // Not his: the same answer as a request this venue does not hold, so a guess learns nothing.
  if (request.guestSessionHash !== command.sessionHash) return refuse('request_missing')

  // The song night's lock is the feature's one mutex, so this read cannot race another report.
  const [existing] = await stx.tx
    .select({ id: alerts.id, details: alerts.details })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, SONG_REPORT_KIND),
        eq(alerts.subjectId, request.id),
      ),
    )
  if (existing !== undefined) {
    // The same tap again: the report was filed the first time, and this answer writes nothing.
    if (existing.details.actionId === command.actionId) {
      return accepted(command.actionId, {
        details: {
          songRequestId: request.id,
          reportId: existing.id,
          state: String(existing.details.state),
          repeated: true,
        },
      })
    }
    // Open, or closed with a reply: he reports a request once.
    return refuse('report_open')
  }
  if (reasonCannotApply(request, command.reason)) return refuse('reason_not_applicable')

  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: SONG_REPORT_KIND,
    audience: 'venue',
    subjectId: request.id,
    // The managers and owners who work the request queue answer it (`songs.refuse`).
    permission: alertPermission(SONG_REPORT_KIND, 'venue'),
    details: {
      songRequestId: request.id,
      reason: command.reason,
      actionId: command.actionId,
      state: 'open',
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'song_request.report',
    songRequestId: request.id,
    toState: 'open',
    reason: command.reason,
    details: { alertId: id },
  })
  await stx.log({
    kind: 'alert.raised',
    songRequestId: request.id,
    reason: SONG_REPORT_KIND,
    details: { alertId: id },
  })
  return accepted(command.actionId, {
    details: { songRequestId: request.id, reportId: id, state: 'open' },
  })
}

/**
 * Staff look at a report (`reviewing`), or close it (`closed`). **A report cannot be closed
 * without a written reply**, and nothing else closes it: Done refuses this kind, and the day's
 * close leaves it open.
 */
export async function replySongReport(
  stx: ServiceTx,
  command: ReplySongReport,
): Promise<ServiceResult> {
  const reply = command.reply?.trim() ?? ''
  if (command.state === 'closed' && reply.length === 0) return refuse('reply_required')
  if (command.state === 'reviewing' && command.reply !== undefined) {
    return refuse('invalid_command')
  }
  if (reply.length > SONG_REPORT_REPLY_MAX) return refuse('invalid_command')

  stx.rows.claim('alert', [command.alertId])
  const [row] = await stx.tx
    .select()
    .from(alerts)
    .where(
      and(
        eq(alerts.id, command.alertId),
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, SONG_REPORT_KIND),
      ),
    )
    .for('update')
  if (row === undefined) return refuse('report_missing')
  const songRequestId = String(row.details.songRequestId)
  const before = String(row.details.state)
  if (before === 'closed') return refuse('report_closed')
  if (command.state === 'reviewing' && before === 'reviewing') {
    return accepted(null, { details: { state: 'reviewing', changed: false } })
  }

  const closing = command.state === 'closed'
  await stx.tx
    .update(alerts)
    .set({
      details: {
        ...row.details,
        state: command.state,
        ...(closing ? { reply, repliedAt: (await stx.dbNow()).toISOString() } : {}),
      },
      ...(closing
        ? { doneAt: sql`now()`, doneBy: stx.provenance.actor, via: stx.via, nextRepeatAt: null }
        : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(alerts.id, row.id))
  await stx.log({
    kind: 'song_request.report',
    songRequestId,
    fromState: before,
    toState: command.state,
    reason: String(row.details.reason),
    details: { alertId: row.id },
  })
  if (closing) {
    await stx.log({
      kind: 'alert.done',
      songRequestId,
      reason: SONG_REPORT_KIND,
      details: { alertId: row.id },
    })
  }
  return accepted(null, { details: { state: command.state, changed: true, songRequestId } })
}
