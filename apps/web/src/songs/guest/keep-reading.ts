// How long the guest's page goes on reading a request (#1323): while its line can still change and
// no longer, because a phone left open must not ask all night (#1203). The waits are counted in
// reads and not in minutes: a hidden page does not read, so it must not find its wait used up.

import { type SongGuestRequest, type SongsState, songStage } from '@restro/shell'

/** How often the guest's requests are read while any of them can still change. */
export const STATE_POLL_MS = 6_000
/** A free song marked played: 72 s of reading, past the minute in which the DJ can undo. */
export const FREE_PLAYED_READS = 12
/** A payment with no ending yet: 12 minutes, past when the venue is told that it is stuck. */
export const MONEY_READS = 120

/**
 * While the DJ's door is closed the page reads now and then, to learn that it has reopened (#1325).
 * Not where the venue takes no requests at all: that is its setting, not the DJ's evening.
 */
export const CLOSED_POLL_MS = 30_000
/** 20 minutes of reading a closed door. */
export const CLOSED_READS = 40

/** Whether a closed door still deserves a read. */
export function wantsClosedRead(door: SongsState['door'] | undefined, spent: number): boolean {
  return door === 'closed' && spent < CLOSED_READS
}

/** The payment states after which the line of a played song stays as it is. */
const MONEY_ENDS: readonly string[] = ['captured', 'released', 'not_charged', 'outcome_unknown']

/** How many reads a request deserves while it stands as it is: no limit, a number, or none. */
export function readsFor(request: SongGuestRequest): number {
  const stage = songStage(request)
  // Card payments stopped before its payment was settled (#1290): how it ends is still to come.
  if (request.stopped !== undefined && stage.kind !== 'waiting' && stage.kind !== 'with_dj') {
    return MONEY_READS
  }
  if (stage.kind === 'played') {
    if (request.ownFree) return FREE_PLAYED_READS
    return MONEY_ENDS.includes(request.moneyState ?? '') ? 0 : MONEY_READS
  }
  if (stage.kind !== 'ended') return Number.POSITIVE_INFINITY
  const unanswered = request.report !== null && request.report.state !== 'closed'
  return stage.release === 'pending' || unanswered ? MONEY_READS : 0
}

/** Each request's wait, by its id: what its line rests on and the reads spent on it so far. */
export type ReadLedger = ReadonlyMap<
  string,
  { readonly line: string; readonly allowed: number; readonly spent: number }
>

/** The ledger after a reading: a changed row starts its wait again, one that left is dropped. */
export function followReads(ledger: ReadLedger, requests: readonly SongGuestRequest[]): ReadLedger {
  return new Map(
    requests.map((request) => {
      const line = JSON.stringify([
        request.status,
        request.moneyState,
        request.moneyWasHeld,
        request.reason,
        request.withdrawn,
        request.report?.state ?? null,
        request.stopped ?? null,
      ])
      const kept = ledger.get(request.id)
      const spent = kept?.line === line ? kept.spent : 0
      return [request.id, { line, allowed: readsFor(request), spent }]
    }),
  )
}

/** One read by the timer, a failed one included, counts against every request. */
export function spendRead(ledger: ReadLedger): ReadLedger {
  return new Map([...ledger].map(([id, wait]) => [id, { ...wait, spent: wait.spent + 1 }]))
}

/** Whether any request still deserves a read. */
export function wantsRead(ledger: ReadLedger): boolean {
  return [...ledger.values()].some((wait) => wait.spent < wait.allowed)
}
