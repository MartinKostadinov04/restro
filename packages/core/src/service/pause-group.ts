// Venues on one POS that pause together (#920; D120's grouping, the review
// `docs/deliverables/2026-12-05-pos-connection-checking-review.md` item 5). When several
// connections of one POS kind pause within minutes of each other, the cause is almost never the
// venues: it is the POS's side or Restro's own worker. Restro's team gets one grouped alert instead
// of one per venue, and the worker finds the group (`connection-tick` reads every organisation as
// the system).
//
// This file is the pure part: which groups are due an alert, and which reason most of their pauses
// share. It reads no database and holds no venue's name or id beyond what the caller passes for the
// alert's row. The numbers are starting values, tuned from practice without a new decision (D120).

import { refusedPauseCauseOf, teamPauseCauseOf } from '../pause-causes'
import type { FailureClass } from './connection-failure'

/** The starting values of the grouped alert, named so they can be tuned in one place. */
export const PAUSE_GROUP = {
  /** Pauses on this many connections of one POS kind make a group. */
  minConnections: 2,
  /** Their starts lie within this long of each other. */
  windowMs: 5 * 60_000,
  /** A further alert (the count grew) comes at least this long after the last one. */
  repeatMs: 10 * 60_000,
  /**
   * A group whose newest pause started longer ago than this is not announced: it is an old outage
   * a restarted worker found, not news. The repeat wait fits inside it, so a pause that joined
   * during the wait is still announced when the wait ends.
   */
  freshMs: 15 * 60_000,
} as const

/** The window in whole minutes, as the alert's words say it. */
export const PAUSE_GROUP_WINDOW_MINUTES = PAUSE_GROUP.windowMs / 60_000

/**
 * What most of a group's pauses share, in #918's terms: a failure class, or the pause's own cause
 * where it has words of its own (a refusal someone at the venue fixes, an answer Restro can't read).
 */
export const GROUP_REASONS = [
  'timeout',
  'connect',
  'http_5xx',
  'http_4xx',
  'degraded',
  'slow',
  'unparseable',
  'refused',
  'training_mode',
  'fiscal_device',
  'credentials',
  'no_rights',
  'cash_desk_missing',
  'period_closed',
  'pos_answer_unreadable',
] as const
export type GroupReason = (typeof GROUP_REASONS)[number]

/** The reason, when it is one of the list; null for anything else. */
export function groupReasonOf(value: unknown): GroupReason | null {
  return GROUP_REASONS.find((known) => known === value) ?? null
}

/**
 * The reason one pause stands for, worded as #918's reasons are (the web's `connectionReason`):
 * a cause Restro's team must fix says so whatever the class, a refusal says its cause, any other
 * failure its class. A pause with no known failure, or an `unknown` or `other` one, stands for no
 * reason.
 */
export function pauseReasonOf(
  cause: string | null | undefined,
  failureClass: FailureClass | null | undefined,
): GroupReason | null {
  if (failureClass === null || failureClass === undefined) return null
  const team = teamPauseCauseOf(cause)
  if (team !== null) return team
  if (failureClass === 'refused') return refusedPauseCauseOf(cause) ?? 'refused'
  return failureClass === 'unknown' || failureClass === 'other' ? null : failureClass
}

/**
 * The reason more than half of the pauses share, or null: a tie, a plurality that is not a
 * majority, or pauses with no known reason fall back to the neutral words.
 */
export function sharedReason(reasons: readonly (GroupReason | null)[]): GroupReason | null {
  const counts = new Map<GroupReason, number>()
  for (const reason of reasons) {
    if (reason !== null) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  for (const [reason, count] of counts) {
    if (count * 2 > reasons.length) return reason
  }
  return null
}

/** One active, Restro-started connection pause, as the group finder needs it. */
export interface GroupedPause {
  readonly tenantId: string
  readonly venueId: string
  readonly integrationId: string
  /** The POS kind of the connection's instance (`integrations.kind`). */
  readonly posKind: string
  /** When the pause started, in milliseconds. */
  readonly startedAt: number
  readonly reason: GroupReason | null
}

/** A grouped alert raised before, whichever organisation holds its row. */
export interface PriorGroupAlert {
  readonly posKind: string
  readonly count: number
  /** When it was raised, in milliseconds. */
  readonly raisedAt: number
}

/** A group that is due its alert. */
export interface DueGroup {
  readonly posKind: string
  readonly count: number
  /** What most of the pauses share, or null for the neutral words. */
  readonly reason: GroupReason | null
  /** The newest pause of the group: its venue holds the alert's row (the alert names no venue). */
  readonly anchor: GroupedPause
}

/** The largest set of one kind's pauses whose starts lie within the window; the latest on a tie. */
function largestWindow(sorted: readonly GroupedPause[]): readonly GroupedPause[] {
  let best: readonly GroupedPause[] = []
  for (let from = 0; from < sorted.length; from += 1) {
    const first = sorted[from] as GroupedPause
    const members = sorted
      .slice(from)
      .filter((pause) => pause.startedAt - first.startedAt <= PAUSE_GROUP.windowMs)
    if (members.length >= best.length) best = members
  }
  return best
}

/**
 * The groups that are due an alert now: for each POS kind, the most connections whose pauses
 * started within the window, when there are at least two and the newest started recently. A group
 * with no earlier alert is announced at once. One an alert already announced (raised after its
 * first pause started) is announced again only when its count grew, and not within `repeatMs` of the
 * last alert. Two kinds never make a group together.
 */
export function groupsDue(
  pauses: readonly GroupedPause[],
  prior: readonly PriorGroupAlert[],
  now: number,
): DueGroup[] {
  const kinds = [...new Set(pauses.map((pause) => pause.posKind))].sort()
  const due: DueGroup[] = []
  for (const posKind of kinds) {
    const sorted = pauses
      .filter((pause) => pause.posKind === posKind)
      .sort((a, b) => a.startedAt - b.startedAt || a.integrationId.localeCompare(b.integrationId))
    const members = largestWindow(sorted)
    if (members.length < PAUSE_GROUP.minConnections) continue
    const anchor = members.at(-1) as GroupedPause
    if (now - anchor.startedAt > PAUSE_GROUP.freshMs) continue
    const earliest = (members[0] as GroupedPause).startedAt
    const last = prior
      .filter((alert) => alert.posKind === posKind && alert.raisedAt >= earliest)
      .sort((a, b) => b.raisedAt - a.raisedAt)[0]
    if (last !== undefined) {
      if (members.length <= last.count) continue
      if (now - last.raisedAt < PAUSE_GROUP.repeatMs) continue
    }
    due.push({
      posKind,
      count: members.length,
      reason: sharedReason(members.map((pause) => pause.reason)),
      anchor,
    })
  }
  return due
}
