// The idle check of a quiet POS connection (D192, #925): while a venue is in service, a
// connection nothing has called successfully for about a minute is asked the connector's read-only
// probe, so a POS that went down is found before a guest sends. Pure: the clock and the random
// source are inputs. The worker (`apps/worker/src/jobs/idle-check.ts`) runs it and feeds each
// answer to the connection's breaker as any POS call's answer (`breaker.ts`): the idle check
// decides nothing of its own, and changes none of the breaker's numbers or rules.
//
// - About once a minute: 60 s, with the breaker's own ±20 % jitter.
// - Skipped while another call succeeded within the last 60 s, and while the connection is paused
//   or the breaker probes it itself (a pause, the watch after a lift, the hold after a timed-out
//   write): those probes are the breaker's.
// - Only between the venue's opening and closing, in its zone (`serviceNightAt`), or while a table
//   staff opened by hand outside them is open (#1346).
// - After a failed check the next comes 15–20 s later, so the breaker's "no success for 60 s, with
//   at least 3 attempts" rule can decide (D120); one failed check never pauses. A check dropped
//   while the connection is failing keeps that pace.

import { type ServiceClock, serviceNightAt } from '../service-hours'
import { jittered } from './breaker'

const SECOND = 1000

/** The idle check's numbers (D192). Starting values, tuned from practice like D120's. */
export const IDLE_CHECK = Object.freeze({
  /** The gap between two checks of a quiet connection, randomised by the breaker's jitter. */
  gapMs: 60 * SECOND,
  /** A check is skipped while another call to the connection succeeded within this. */
  quietMs: 60 * SECOND,
  /** After a failed check the next comes this long later, anywhere between the two. */
  failedGapMs: [15 * SECOND, 20 * SECOND] as readonly [number, number],
})

/**
 * True between the night's opening and its closing at `now`, in the venue's zone. A closed night
 * has neither, so it is never in service hours.
 */
export function inServiceHours(now: Date, clock: ServiceClock): boolean {
  const night = serviceNightAt(now, clock)
  if (night.opensAt === null || night.closesAt === null) return false
  const t = now.getTime()
  return t >= night.opensAt.getTime() && t < night.closesAt.getTime()
}

/** What the idle check knows of one connection at `now`. */
export interface IdleCheckInput {
  readonly now: number
  /**
   * A venue the connection serves, with Ordering on, is between its opening and closing or has a
   * table staff opened by hand outside them.
   */
  readonly inService: boolean
  /**
   * The connection is paused, or its breaker probes it itself: a pause, the watch after a lift, or
   * the hold after a write timed out. The idle check never adds to those probes.
   */
  readonly probing: boolean
  /** The last good call or probe on the connection, as this process saw it; null for none. */
  readonly lastGoodAt: number | null
  /** When this process's last idle check of the connection was answered; null for none. */
  readonly lastCheckAt: number | null
  /** When the next check is due; null when none is planned yet (a fresh process). */
  readonly dueAt: number | null
}

/** What to do with one connection now. */
export type IdleCheckStep =
  /** Nothing until the minute tick finds the connection quiet and in service again. */
  | { readonly kind: 'stop'; readonly reason: 'outside_hours' | 'probing' }
  /** Not yet: look again at `at`. */
  | { readonly kind: 'wait'; readonly reason: 'not_due' | 'recent_call'; readonly at: number }
  | { readonly kind: 'check' }

/**
 * The idle check's step for one connection. A good call other than the check's own (one answered
 * after it) within the last 60 s puts the check off to about a minute after that call.
 */
export function idleCheckStep(input: IdleCheckInput, random: () => number): IdleCheckStep {
  if (!input.inService) return { kind: 'stop', reason: 'outside_hours' }
  if (input.probing) return { kind: 'stop', reason: 'probing' }
  if (input.dueAt !== null && input.now < input.dueAt) {
    return { kind: 'wait', reason: 'not_due', at: input.dueAt }
  }
  const { lastGoodAt, lastCheckAt } = input
  if (
    lastGoodAt !== null &&
    (lastCheckAt === null || lastGoodAt > lastCheckAt) &&
    input.now - lastGoodAt < IDLE_CHECK.quietMs
  ) {
    const gap = Math.max(IDLE_CHECK.quietMs, jittered(IDLE_CHECK.gapMs, random))
    return { kind: 'wait', reason: 'recent_call', at: lastGoodAt + gap }
  }
  return { kind: 'check' }
}

/** How a check ended, as the schedule takes it. `no_turn`: it never left, nothing was recorded. */
export type IdleCheckOutcome = 'good' | 'bad' | 'refused' | 'no_turn'

/**
 * When the next check is due after one ended at `now`: 15–20 s after a failed or refused one,
 * otherwise about a minute. A check that got no turn is dropped and waits its minute, unless the
 * connection is `failing` (the breaker counts failed calls since the last good one): then it keeps
 * the 15–20 s pace, so a dropped check never puts the breaker's decision off by a minute.
 */
export function nextIdleCheckAt(
  outcome: IdleCheckOutcome,
  now: number,
  random: () => number,
  failing = false,
): number {
  if (outcome === 'bad' || outcome === 'refused' || (outcome === 'no_turn' && failing)) {
    const [from, to] = IDLE_CHECK.failedGapMs
    return now + from + Math.round(random() * (to - from))
  }
  return now + jittered(IDLE_CHECK.gapMs, random)
}

/** The first check of a connection a process has not checked yet: about a minute from `now`. */
export function firstIdleCheckAt(now: number, random: () => number): number {
  return now + jittered(IDLE_CHECK.gapMs, random)
}
