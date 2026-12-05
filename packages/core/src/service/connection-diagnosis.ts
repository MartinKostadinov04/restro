// Why a POS connection fails (#918; review `docs/deliverables/2026-12-05-pos-connection-checking-review.md`
// items 2 and 3). The worker classifies what happened on a connection into a fixed failure class
// with fixed numbers and codes; its breaker registry keeps the last good call, the last failure and
// the last five probes, and writes them on the connection pause's row (`details.diagnosis`) through
// `connection.pause` and `pause.transition`. The instance's Status card and the Log read them back.
//
// A diagnosis holds fixed codes and numbers only: never an error's message, a response body, a URL,
// a host, a credential or a header. The schemas are strict and hold no free text, so nothing else
// can be written. The breaker never decides on any of it (`breaker.ts` reads none of these fields).

import { z } from 'zod'

import type { BreakerEvent } from './breaker'
import {
  FAILURE_CLASSES,
  FAILURE_SOURCES,
  type FailureClass,
  type FailureFields,
  FailureFieldsSchema,
  type FailureSource,
  failureShape,
  MAX_MS,
  Ms,
  POS_CODES,
  type PosCode,
} from './connection-failure'

/** How many probe results the diagnosis keeps. */
export const RECENT_PROBES = 5

const At = z.iso.datetime({ offset: true })

/** The last failure on the connection: when, where, and its fields. */
export const ConnectionFailureSchema = z.strictObject({
  at: At,
  source: z.enum(FAILURE_SOURCES),
  ...failureShape,
})
export type ConnectionFailure = z.output<typeof ConnectionFailureSchema>

/** One probe's result. */
export const ProbeRecordSchema = z.strictObject({
  at: At,
  outcome: z.enum(['good', 'bad', 'refused']),
  class: z.enum(FAILURE_CLASSES).optional(),
  ms: Ms,
})
export type ProbeRecord = z.output<typeof ProbeRecordSchema>

/** What the pause row keeps in `details.diagnosis`. */
export const ConnectionDiagnosisSchema = z.strictObject({
  /** The last good call or probe on this connection, as this worker process saw it. */
  lastGood: z.strictObject({ at: At, ms: Ms.optional() }).nullable(),
  lastFailure: ConnectionFailureSchema.nullable(),
  /** The last probes, oldest first. */
  recent: z.array(ProbeRecordSchema).max(RECENT_PROBES),
})
export type ConnectionDiagnosis = z.output<typeof ConnectionDiagnosisSchema>

/** Nothing seen yet. */
export function emptyDiagnosis(): ConnectionDiagnosis {
  return { lastGood: null, lastFailure: null, recent: [] }
}

/** Whole milliseconds within the schema's range. */
export function wholeMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0
  return Math.min(MAX_MS, Math.max(0, Math.round(ms)))
}

/** The code when it is one the diagnosis keeps. */
export function posCodeOf(code: string | null | undefined): PosCode | undefined {
  return (POS_CODES as readonly string[]).includes(code ?? '') ? (code as PosCode) : undefined
}

/** Only the schema's fields: whatever else an object carries is dropped. */
function onlyFields(failure: FailureFields): FailureFields {
  const parsed = FailureFieldsSchema.safeParse({
    class: failure.class,
    ...(failure.ms === undefined ? {} : { ms: wholeMs(failure.ms) }),
    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
    ...(failure.netCode === undefined ? {} : { netCode: failure.netCode }),
    ...(failure.posCode === undefined ? {} : { posCode: failure.posCode }),
    ...(failure.errorClass === undefined ? {} : { errorClass: failure.errorClass }),
  })
  return parsed.success ? parsed.data : { class: failure.class }
}

/**
 * The diagnosis after one breaker event at `now`: a good call or probe is the last good one, a
 * failed one the last failure, and a probe joins the last five. An event without a class gets the
 * one its kind implies (a failed call `other`, a timed-out write `timeout`, a refusal `refused`).
 * Pure; the breaker's own step is untouched by it.
 */
export function noteDiagnosis(
  diagnosis: ConnectionDiagnosis,
  event: BreakerEvent,
  now: number,
): ConnectionDiagnosis {
  const at = new Date(now).toISOString()
  const fail = (
    source: FailureSource,
    failure: FailureFields,
    ms?: number,
  ): ConnectionDiagnosis => {
    const fields = onlyFields({
      ...failure,
      ...(failure.ms === undefined && ms !== undefined ? { ms } : {}),
    })
    return { ...diagnosis, lastFailure: { at, source, ...fields } }
  }
  const good = (ms: number | undefined): ConnectionDiagnosis => ({
    ...diagnosis,
    lastGood: { at, ...(ms === undefined ? {} : { ms: wholeMs(ms) }) },
  })
  switch (event.kind) {
    case 'call':
      return event.ok
        ? good(event.elapsedMs)
        : fail('call', event.failure ?? { class: 'other' }, event.elapsedMs)
    case 'write_timeout':
      return fail('write', event.failure ?? { class: 'timeout' })
    case 'refused': {
      const posCode = posCodeOf(event.cause)
      return fail(
        event.source ?? 'call',
        event.failure ?? { class: 'refused', ...(posCode === undefined ? {} : { posCode }) },
        event.ms,
      )
    }
    case 'probe': {
      const ms = wholeMs(event.ms ?? 0)
      const posCode = posCodeOf(event.cause)
      const failure: FailureFields | null =
        event.outcome === 'good'
          ? null
          : (event.failure ??
            (event.outcome === 'refused'
              ? { class: 'refused', ...(posCode === undefined ? {} : { posCode }) }
              : { class: 'other' }))
      const record: ProbeRecord = {
        at,
        outcome: event.outcome,
        ...(failure === null ? {} : { class: failure.class }),
        ms,
      }
      const noted = failure === null ? good(event.ms) : fail('probe', failure, event.ms)
      return { ...noted, recent: [...diagnosis.recent, record].slice(-RECENT_PROBES) }
    }
    default:
      return diagnosis
  }
}

/**
 * The diagnosis a new pause starts with: the probes at or after `since` (when the breaker opened)
 * only, so a pause never shows the probes of an earlier one. The last good call and the last
 * failure stay (`pauseFailure` already weighs the failure against the pause's start).
 */
export function diagnosisSince(diagnosis: ConnectionDiagnosis, since: number): ConnectionDiagnosis {
  return { ...diagnosis, recent: diagnosis.recent.filter((probe) => Date.parse(probe.at) >= since) }
}

/** The diagnosis a pause row keeps, or null for a row written before it was kept (or a bad one). */
export function diagnosisOf(
  details: Readonly<Record<string, unknown>>,
): ConnectionDiagnosis | null {
  const parsed = ConnectionDiagnosisSchema.safeParse(details.diagnosis)
  return parsed.success ? parsed.data : null
}

/** When the breaker on a pause row opened (its state's `open.since`), or null. */
function openedAt(breaker: unknown): number | null {
  if (typeof breaker !== 'object' || breaker === null) return null
  const open = (breaker as { open?: unknown }).open
  if (typeof open !== 'object' || open === null) return null
  const since = (open as { since?: unknown }).since
  return typeof since === 'number' && Number.isFinite(since) ? since : null
}

/**
 * The failure that explains a pause: the last failure, when it happened at or after the breaker
 * opened (a pause for Unconfirmed orders is not explained by an older failed call). Null without
 * one.
 */
export function pauseFailure(
  diagnosis: ConnectionDiagnosis | null,
  breaker: unknown,
): ConnectionFailure | null {
  const failure = diagnosis?.lastFailure ?? null
  if (failure === null) return null
  const since = openedAt(breaker)
  return since === null || Date.parse(failure.at) >= since ? failure : null
}

/** A failure as a Log entry's flat details (`log.ts` keeps flat facts). */
export function failureLogDetails(failure: FailureFields): Record<string, string | number> {
  const fields = onlyFields(failure)
  return {
    failureClass: fields.class,
    ...(fields.ms === undefined ? {} : { failureMs: fields.ms }),
    ...(fields.httpStatus === undefined ? {} : { httpStatus: fields.httpStatus }),
    ...(fields.netCode === undefined ? {} : { netCode: fields.netCode }),
    ...(fields.posCode === undefined ? {} : { posCode: fields.posCode }),
    ...(fields.errorClass === undefined ? {} : { errorClass: fields.errorClass }),
  }
}

/** A Log entry's failure, read back from its details; null where it names none (or a bad one). */
export function failureOfLogDetails(
  details: Readonly<Record<string, unknown>>,
): FailureFields | null {
  if (details.failureClass === undefined) return null
  const parsed = FailureFieldsSchema.safeParse({
    class: details.failureClass,
    ...(details.failureMs === undefined ? {} : { ms: details.failureMs }),
    ...(details.httpStatus === undefined ? {} : { httpStatus: details.httpStatus }),
    ...(details.netCode === undefined ? {} : { netCode: details.netCode }),
    ...(details.posCode === undefined ? {} : { posCode: details.posCode }),
    ...(details.errorClass === undefined ? {} : { errorClass: details.errorClass }),
  })
  return parsed.success ? parsed.data : null
}

/**
 * What a screen shows of a failure: its class and time for everyone (the reason's words need
 * them), the fixed codes for Restro's team only (#918).
 */
export interface FailureView {
  readonly class: FailureClass
  readonly ms: number | null
  /** The whole failure (class, HTTP status, network code, POS code, time, our error's class). */
  readonly team: FailureFields | null
}

/** The view of a failure, its codes kept for an operator only; null for none. */
export function failureView(failure: FailureFields | null, operator: boolean): FailureView | null {
  if (failure === null) return null
  // Only the fixed fields: a stored failure's time and source are not codes.
  return {
    class: failure.class,
    ms: failure.ms ?? null,
    team: operator ? onlyFields(failure) : null,
  }
}
