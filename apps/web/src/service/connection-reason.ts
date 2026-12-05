// Why a POS connection is paused, in words (#918): the failure's class as a sentence with the
// system's name, for the Status card's Ordering row and the Log's `pause.started` line, both in
// the `tonight` messages (`cw_*`). Built from fixed codes only: a failure never holds an error's
// text, so none can reach these words. The codes themselves are for Restro's team (`teamCodes`).
import { refusedPauseCauseOf, teamPauseCauseOf } from '@restro/core'

import type { OrderingPauseView } from '@/server/integration/view'

/** A failure as a screen gets it: its class and time, and its codes for Restro's team only. */
export type FailureOnScreen = NonNullable<OrderingPauseView['failure']>

/** The translator of the `tonight` messages. */
export type Say = (key: string, values?: Record<string, string | number>) => string

/** The reason's message key of each failure class; the keys stay stable. */
export const REASON_KEYS: Readonly<Record<FailureOnScreen['class'], string>> = {
  timeout: 'cw_timeout',
  connect: 'cw_connect',
  http_5xx: 'cw_http_5xx',
  http_4xx: 'cw_http_4xx',
  degraded: 'cw_degraded',
  slow: 'cw_slow',
  unparseable: 'cw_unparseable',
  refused: 'cw_refused',
  unknown: 'cw_unclear',
  other: 'cw_unclear',
}

/** Whole seconds, at least one, for a timeout's words. */
const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000))

/**
 * The reason in words, e.g. "sim-pos could not be reached"; null where no failure is known. A
 * refusal says its pause's cause where the cause has words (`lg_cz_*`, #921): "the POS is in
 * training mode", not "the POS refused the request"; `cw_refused` stays for any other. A pause
 * Restro's team must fix says its cause whatever the failure's class (#919).
 */
export function connectionReason(
  say: Say,
  failure: FailureOnScreen | null | undefined,
  source: string,
  cause?: string | null,
): string | null {
  if (failure === null || failure === undefined) return null
  const team = teamPauseCauseOf(cause)
  if (team !== null) return say(`lg_cz_${team}`, { source })
  if (failure.class === 'refused') {
    const refused = refusedPauseCauseOf(cause)
    if (refused !== null) return say(`lg_cz_${refused}`, { source })
  }
  if (failure.class === 'timeout') {
    return failure.ms === null
      ? say('cw_timeout_bare', { source })
      : say(REASON_KEYS.timeout, { source, s: seconds(failure.ms) })
  }
  return say(REASON_KEYS[failure.class], { source })
}

/** The failure's fixed codes for Restro's team, e.g. "http_5xx · HTTP 503 · 812 ms"; null for none. */
export function teamCodes(failure: FailureOnScreen | null | undefined): string | null {
  const team = failure?.team
  if (team === null || team === undefined) return null
  return [
    team.class,
    team.httpStatus === undefined ? null : `HTTP ${team.httpStatus}`,
    team.netCode ?? null,
    team.posCode ?? null,
    team.errorClass ?? null,
    team.ms === undefined ? null : `${team.ms} ms`,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ')
}
