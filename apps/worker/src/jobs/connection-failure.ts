// What kind of failure a POS call or probe was (#918): a fixed class with fixed numbers and codes
// (`FailureFields` in core), never the error's message, a response body, a URL, a host, a
// credential or a header. The breaker never decides on it; the diagnosis on the pause row shows it.
//
// From a thrown error, in this order:
// - an HTTP status the connector's own error type exposes (a numeric `status`): `http_4xx`/`http_5xx`;
// - an abort or a timeout (an error named `AbortError` or `…TimeoutError`, or a timeout code): `timeout`;
// - a network code from the fixed list, anywhere along the error's `cause` chain: `connect`, the
//   code kept as `netCode` (a certificate error by its `CERT_` prefix only);
// - a schema failure (Zod's issues, or the connector's own unexpected answer): `unparseable`;
// - anything else: `other`, with the error's class name only when it is one of ours.
// From a probe's answer: a refusal, training mode or the fiscal device out is `refused` with its
// code, `unknown` is `unknown`, a degraded answer `degraded`, a correct one past the budget `slow`.

import type { ProbeResult } from '@restro/core'
import {
  BREAKER,
  type FailureFields,
  NET_CODES,
  type NetCode,
  OUR_ERROR_CLASSES,
  type OurErrorClass,
  posCodeOf,
  wholeMs,
} from '@restro/core/service'
import { SimPosConnectorError } from '@restro/sim-pos'

/** How deep the `cause` chain is followed. */
const CAUSE_DEPTH = 5

/** Timeouts of Node's own HTTP client (undici), by their fixed codes. */
const TIMEOUT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
])

/** The error and its causes, itself first. */
function causes(error: unknown): object[] {
  const found: object[] = []
  let at: unknown = error
  while (typeof at === 'object' && at !== null && found.length < CAUSE_DEPTH) {
    if (found.includes(at)) break
    found.push(at)
    at = (at as { cause?: unknown }).cause
  }
  return found
}

const field = (value: object, key: string): unknown => (value as Record<string, unknown>)[key]
const textOf = (value: object, key: string): string | null => {
  const read = field(value, key)
  return typeof read === 'string' ? read : null
}

/** A code from the fixed list (a certificate error by its prefix only), or null. */
export function netCodeOf(code: string | null): NetCode | null {
  if (code === null) return null
  if (code.startsWith('CERT_')) return 'CERT_*'
  return (NET_CODES as readonly string[]).includes(code) ? (code as NetCode) : null
}

const withMs = (fields: FailureFields, ms: number | undefined): FailureFields =>
  ms === undefined ? fields : { ...fields, ms: wholeMs(ms) }

/** Classifies a thrown error; `ms` is how long the call took, where known. */
export function failureOfError(error: unknown, ms?: number): FailureFields {
  const chain = causes(error)
  for (const one of chain) {
    const status = field(one, 'status')
    if (Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599) {
      const httpStatus = status as number
      return withMs({ class: httpStatus >= 500 ? 'http_5xx' : 'http_4xx', httpStatus }, ms)
    }
  }
  for (const one of chain) {
    const name = textOf(one, 'name')
    // A connector's own timeout error is named so too (`…TimeoutError`).
    if (name === 'AbortError' || name?.endsWith('TimeoutError') === true) {
      return withMs({ class: 'timeout' }, ms)
    }
    if (TIMEOUT_CODES.has(textOf(one, 'code') ?? '')) return withMs({ class: 'timeout' }, ms)
  }
  for (const one of chain) {
    const netCode = netCodeOf(textOf(one, 'code'))
    if (netCode !== null) return withMs({ class: 'connect', netCode }, ms)
  }
  for (const one of chain) {
    if (one instanceof SimPosConnectorError && one.code === 'unexpected_answer') {
      return withMs({ class: 'unparseable' }, ms)
    }
    if (textOf(one, 'name') === 'ZodError' || Array.isArray(field(one, 'issues'))) {
      return withMs({ class: 'unparseable' }, ms)
    }
  }
  const name = error instanceof Error ? error.name : null
  const errorClass = (OUR_ERROR_CLASSES as readonly string[]).includes(name ?? '')
    ? (name as OurErrorClass)
    : null
  return withMs({ class: 'other', ...(errorClass === null ? {} : { errorClass }) }, ms)
}

/** An incomplete reading: one of the wrong shape is `unparseable`, one the POS left incomplete `unknown`. */
export function readingFailure(parsed: boolean, ms?: number): FailureFields {
  return withMs({ class: parsed ? 'unknown' : 'unparseable' }, ms)
}

/** Classifies a probe's answer that is not good; null for a good one. */
export function failureOfProbe(result: ProbeResult, elapsedMs: number): FailureFields | null {
  const ms = wholeMs(elapsedMs)
  if (result.kind === 'refused') {
    const posCode = posCodeOf(result.refusal.code)
    return { class: 'refused', ms, ...(posCode === undefined ? {} : { posCode }) }
  }
  if (result.kind === 'unknown') return { class: 'unknown', ms }
  if (result.mode === 'training') return { class: 'refused', ms, posCode: 'training_mode' }
  if (result.fiscalDevice === 'fault') return { class: 'refused', ms, posCode: 'fiscal_device' }
  if (result.degraded === true) return { class: 'degraded', ms }
  if (elapsedMs > BREAKER.probeBudgetMs) return { class: 'slow', ms }
  return null
}
