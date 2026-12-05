// The causes of a connection pause that have words of their own (D120; #921). One list, read by
// every place that words a pause: Tonight's Restro banner, the Log's pause entry, the Status card's
// Ordering row and the "Ordering is paused" alert. A cause not in it is worded as "a problem with
// the system" and its code is never shown.
//
// Two kinds: Restro waits and resumes by itself (the breaker's two causes), and someone at the
// venue must fix something in the POS (a probe's or a refusal's code). The codes are the ones that
// exist: `BREAKER_CAUSES` (./service/breaker), `PROBE_CAUSES` (the worker's connection job) and the
// connector's `REFUSAL_CODES`; a test pins that each is one of them.

/** Restro waits and resumes by itself: nobody at the venue needs to do anything. */
export const WAITING_PAUSE_CAUSES = ['pos_unreachable', 'unconfirmed_orders'] as const

/** The POS refused, and someone at the venue must fix something; Restro resumes once it is fixed. */
export const REFUSED_PAUSE_CAUSES = [
  'training_mode',
  'fiscal_device',
  'credentials',
  'no_rights',
  'cash_desk_missing',
  'period_closed',
] as const

/** Every cause with words of its own. */
export const PAUSE_CAUSES = [...WAITING_PAUSE_CAUSES, ...REFUSED_PAUSE_CAUSES] as const

export type PauseCause = (typeof PAUSE_CAUSES)[number]
export type RefusedPauseCause = (typeof REFUSED_PAUSE_CAUSES)[number]

/** The cause with words of its own that this code is; null for any other (words say "a problem"). */
export function pauseCauseOf(cause: string | null | undefined): PauseCause | null {
  return PAUSE_CAUSES.find((known) => known === cause) ?? null
}

/** The cause of a refusal that someone at the venue fixes; null for any other. */
export function refusedPauseCauseOf(cause: string | null | undefined): RefusedPauseCause | null {
  return REFUSED_PAUSE_CAUSES.find((known) => known === cause) ?? null
}
