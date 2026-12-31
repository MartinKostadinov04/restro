// What kind of failure a POS call or probe was (#918): the fixed classes, codes and numbers a
// failure may hold, and their strict schema. Never an error's message, a response body, a URL, a
// host, a credential or a header. Shared by the breaker's events (`breaker.ts`) and the diagnosis
// on the pause row (`connection-diagnosis.ts`).

import { z } from 'zod'

/** What kind of failure it was. */
export const FAILURE_CLASSES = [
  /** The call outlived its budget (late, an abort, a timeout). */
  'timeout',
  /** The request never got an answer from the host. */
  'connect',
  /** The POS answered with an HTTP error, where the connector's error type exposes the status. */
  'http_5xx',
  'http_4xx',
  /** The POS answered but says it is degraded. */
  'degraded',
  /** A correct answer that took longer than the probe budget. */
  'slow',
  /** The answer failed the schema (ours or the connector's own). */
  'unparseable',
  /** A definite refusal; `posCode` says which. */
  'refused',
  /** The probe answered `unknown`, or a reading came back incomplete. */
  'unknown',
  /** Anything else. */
  'other',
] as const
export type FailureClass = (typeof FAILURE_CLASSES)[number]

/**
 * The network error codes kept as `netCode`; any other code is left out. A certificate error is
 * kept by its prefix only (`CERT_*`), never its own name.
 */
export const NET_CODES = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'CERT_*',
] as const
export type NetCode = (typeof NET_CODES)[number]

/**
 * A refusal's own code, or a probe's (training mode; a fiscal device out is a refusal code too).
 * Written out: the service path imports no connector file (`no-outbound.test.ts`). The diagnosis
 * test holds it equal to the connectors' `REFUSAL_CODES` and `training_mode`.
 */
export const POS_CODES = [
  'bill_closed',
  'bill_locked',
  'needs_first_item',
  'item_unavailable',
  'line_refused',
  'amount_mismatch',
  'already_done',
  'bill_changed',
  'bill_not_empty',
  'busy',
  'read_failed',
  'credentials',
  'no_rights',
  'cash_desk_missing',
  'period_closed',
  'fiscal_device',
  'not_supported',
  'training_mode',
] as const
export type PosCode = (typeof POS_CODES)[number]

/** The error classes of ours kept by name on an `other` failure; any other class is left out. */
export const OUR_ERROR_CLASSES = [
  'SimPosConnectorError',
  'ServiceConnectorRefused',
  'SimHostNotAllowedError',
  'UndefinedBehaviour',
  'SimSetupError',
] as const
export type OurErrorClass = (typeof OUR_ERROR_CLASSES)[number]

/** Where a failure happened. */
export const FAILURE_SOURCES = ['probe', 'call', 'write'] as const
export type FailureSource = (typeof FAILURE_SOURCES)[number]

/** The longest time a failure keeps, in milliseconds. */
export const MAX_MS = 24 * 60 * 60_000
/** Whole milliseconds within range. */
export const Ms = z.int().nonnegative().max(MAX_MS)

export const failureShape = {
  class: z.enum(FAILURE_CLASSES),
  /** How long it took, in whole milliseconds. */
  ms: Ms.optional(),
  httpStatus: z.int().min(400).max(599).optional(),
  netCode: z.enum(NET_CODES).optional(),
  posCode: z.enum(POS_CODES).optional(),
  errorClass: z.enum(OUR_ERROR_CLASSES).optional(),
}

/** A failure's class and its fixed numbers and codes, as the worker classifies it. */
export const FailureFieldsSchema = z.strictObject(failureShape)
export type FailureFields = z.output<typeof FailureFieldsSchema>
