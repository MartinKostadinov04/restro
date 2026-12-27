// What a failed Stripe call means for a write: a definite "no" with its reach, or `unknown`.
// Only answers Stripe's docs call final are refusals; everything else (a timeout, a lost
// connection, a 5xx, a 409, a 424, a rate limit, a lock timeout) is `unknown`, and the platform reads the
// payment back (D125 3.9).
//
// Sources:
//   https://docs.stripe.com/error-low-level.md (HTTP codes; 5xx and 409 are not final; a 500
//     stored for an idempotency key is replayed for it, with `Idempotent-Replayed: true`)
//   https://docs.stripe.com/api/errors.md (424 "External Dependency Failed": a failure outside
//     Stripe; the docs don't say whether the request took effect, so it is never read as a refusal)
//   https://docs.stripe.com/api/errors.md (error types; `payment_intent` on a PaymentIntent error)
//   https://docs.stripe.com/error-codes.md (`payment_intent_unexpected_state`, `amount_too_large`,
//     `amount_too_small`, `charge_expired_for_capture`, `resource_missing`, `account_invalid`, ...)
//   https://docs.stripe.com/api/errors.md (`invalid_request_error`: "Invalid request errors arise when
//     your request has invalid parameters"; `param`: "If the error is parameter-specific, the
//     parameter related to the error")
//   https://docs.stripe.com/api/idempotent_requests.md (a key reused with other parameters)

import {
  type AccessRefusalReason,
  type PaymentRefusal,
  type PaymentRefusalCode,
  type PaymentRefusalTrace,
  type PaymentWriteOutcome,
  RefusalRequestIdSchema,
  RefusalTokenSchema,
  RefusalTypeSchema,
} from '@restro/core'

import { PaymentIntentSchema, type StripePaymentIntent } from './api'
import { withoutSecrets } from './config'

/** The fields of a stripe-node error this package reads (`StripeError` in `stripe/esm/Error`). */
export interface StripeErrorLike {
  /** stripe-node's class name (`StripeIdempotencyError`, ...). */
  readonly type?: string
  /** Stripe's own error type (`idempotency_error`, `invalid_request_error`, ...). */
  readonly rawType?: string
  readonly statusCode?: number
  /** Stripe's id of the request (`req_...`); the same id is in `headers['request-id']`. */
  readonly requestId?: string
  readonly code?: string
  /** The request parameter a parameter-specific error is about. */
  readonly param?: string
  readonly message?: string
  readonly headers?: Record<string, string | undefined>
  readonly payment_intent?: unknown
}

/** The write a refusal is about: it decides how a payment in the wrong state reads. */
export type WriteStep =
  | 'createHold'
  | 'capture'
  | 'release'
  | 'startConnection'
  | 'prepareDomain'
  | 'refundLine'

/** What a failed call reads as. `released` is a release of an intent already cancelled. */
export type Classified =
  | { kind: 'refused'; refusal: PaymentRefusal }
  | { kind: 'unknown'; reason: string }
  | { kind: 'already_released'; intent: StripePaymentIntent }

function asError(error: unknown): StripeErrorLike {
  return typeof error === 'object' && error !== null ? (error as StripeErrorLike) : {}
}

/** Stripe's own words for the Restro team's Log: its type, code and message, with no secret. */
export function detailOf(error: unknown): string {
  const e = asError(error)
  const parts = [e.rawType ?? e.type, e.statusCode, e.code, e.message].filter(
    (part) => part !== undefined && part !== '',
  )
  return withoutSecrets(parts.join(' ')).slice(0, 500)
}

/**
 * What Stripe said, kept only where each part has a strict shape (a token, a status, a request
 * id), else null: no message, so nothing a guest typed. For the worker's log.
 */
export function traceOf(error: unknown): PaymentRefusalTrace {
  const e = asError(error)
  const token = (value: unknown) => {
    const parsed = RefusalTokenSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  }
  const requestId = RefusalRequestIdSchema.safeParse(e.requestId ?? e.headers?.['request-id'])
  // Stripe's own type first; stripe-node's class name (`StripePermissionError`) only as a fallback.
  const type = RefusalTokenSchema.safeParse(e.rawType)
  const className = RefusalTypeSchema.safeParse(e.type)
  const { statusCode } = e
  return {
    type: type.success ? type.data : className.success ? className.data : null,
    status:
      typeof statusCode === 'number' &&
      Number.isInteger(statusCode) &&
      statusCode >= 100 &&
      statusCode <= 599
        ? statusCode
        : null,
    code: token(e.code),
    requestId: requestId.success ? requestId.data : null,
  }
}

function refused(code: PaymentRefusalCode, error: unknown): Classified {
  const scope = code === 'access_lost' || code === 'account_restricted' ? 'account' : 'payment'
  return {
    kind: 'refused',
    refusal: { code, scope, detail: detailOf(error), trace: traceOf(error) },
  }
}

/** True when the failure says nothing final: the call may or may not have landed. */
function isUnknown(e: StripeErrorLike): boolean {
  if (e.statusCode === undefined) return true // no answer: a timeout or a lost connection
  if (e.statusCode >= 500) return true
  if (e.statusCode === 409 || e.statusCode === 424 || e.statusCode === 429) return true
  return e.code === 'lock_timeout' || e.code === 'rate_limit' || e.code === 'idempotency_key_in_use'
}

/**
 * Error codes whose meaning on https://docs.stripe.com/error-codes.md is that the account does not
 * offer what the request asks for. They stay `not_supported` even when Stripe names a `param`:
 * - `capability_not_active`: "Your account is missing the active capabilities required to access
 *   this endpoint."
 * - `payment_method_unactivated`: "The operation can’t be performed because the payment method
 *   used hasn’t been activated."
 * - `sepa_unsupported_account`: "Your account doesn’t support SEPA payments."
 */
const ACCOUNT_DOES_NOT_OFFER = new Set([
  'capability_not_active',
  'payment_method_unactivated',
  'sepa_unsupported_account',
])

/** The refusal of a capture or a release of an intent that is not in the state the step needs. */
function wrongState(step: WriteStep, error: unknown, intent: StripePaymentIntent): Classified {
  if (intent.status === 'succeeded') return refused('already_captured', error)
  if (intent.status === 'canceled') {
    if (step === 'release') return { kind: 'already_released', intent }
    // `automatic` and `expired`: Stripe dropped the hold itself
    // (https://docs.stripe.com/api/payment_intents/object.md#payment_intent_object-cancellation_reason).
    const expired = ['automatic', 'expired'].includes(intent.cancellation_reason ?? '')
    return refused(expired ? 'hold_expired' : 'not_held', error)
  }
  return refused('not_held', error)
}

/** A failed call of `step`, classified. */
export function classify(step: WriteStep, error: unknown): Classified {
  const e = asError(error)
  if (isUnknown(e)) {
    const replayed = e.headers?.['idempotent-replayed'] === 'true'
    const reason = replayed
      ? `Stripe answered the server error it stored for this key (D127 3.15): ${detailOf(error)}`
      : `no final answer from Stripe: ${detailOf(error)}`
    return { kind: 'unknown', reason: reason.slice(0, 500) }
  }
  if (e.rawType === 'idempotency_error' || e.type === 'StripeIdempotencyError') {
    return refused('key_reused', error)
  }
  if (e.statusCode === 401 || e.statusCode === 403 || e.code === 'account_invalid') {
    return refused('access_lost', error)
  }
  if (e.code === 'resource_missing' || e.statusCode === 404) return refused('not_found', error)
  if (e.code === 'amount_too_small') return refused('amount_too_small', error)
  // A capture above `amount_capturable` is refused with `amount_too_large` (the sandbox, 10-26;
  // the error-codes page names it "greater than the maximum amount allowed").
  if (e.code === 'amount_too_large' && step === 'capture') {
    return refused('amount_above_hold', error)
  }
  // A refund above what is left of the charge, or of one already refunded in full.
  if (
    step === 'refundLine' &&
    (e.code === 'amount_too_large' || e.code === 'charge_already_refunded')
  ) {
    return refused('amount_above_remaining', error)
  }
  // A charge in dispute, or one that cannot be refunded any more, is not refundable.
  if (
    step === 'refundLine' &&
    (e.code === 'charge_disputed' || e.code === 'refund_disputed_payment')
  ) {
    return refused('not_eligible', error)
  }
  if (e.code === 'charge_already_captured') return refused('already_captured', error)
  if (
    e.code === 'charge_expired_for_capture' ||
    e.code === 'capture_charge_authorization_expired'
  ) {
    return refused('hold_expired', error)
  }
  if (e.code === 'payment_intent_unexpected_state' && (step === 'capture' || step === 'release')) {
    const intent = PaymentIntentSchema.safeParse(e.payment_intent)
    if (intent.success) return wrongState(step, error, intent.data)
    return refused(step === 'capture' ? 'not_held' : 'not_supported', error)
  }
  // A field of the request Stripe refused as invalid (#902): a value we built wrong or one the
  // guest typed, not the venue's account. A capture refused for a field stays `capture_refused`
  // below, because the owner must hear of a live hold Stripe will not capture (D127 3.14). The
  // refusal's `detail` may carry the refused value (a guest's email) and must be stripped before
  // anything logs or stores it (D189 point 8).
  if (
    step !== 'capture' &&
    e.rawType === 'invalid_request_error' &&
    e.param !== undefined &&
    e.param !== '' &&
    !(e.code !== undefined && ACCOUNT_DOES_NOT_OFFER.has(e.code))
  ) {
    return refused('request_invalid', error)
  }
  // Any other definite no (a 400 or 402): the capture of a live hold Stripe refused (D127 3.14),
  // or a step Stripe does not do for this account.
  return refused(step === 'capture' ? 'capture_refused' : 'not_supported', error)
}

/**
 * A classified failure as a write outcome (an `already_released` is the caller's to answer).
 * `error` is what was classified: an `unknown` keeps Stripe's id of the call from it, if Stripe
 * answered at all; a refusal has it in its trace.
 */
export function failedWrite<R>(
  classified: Exclude<Classified, { kind: 'already_released' }>,
  error: unknown,
): PaymentWriteOutcome<R> {
  return classified.kind === 'refused'
    ? { kind: 'refused', refusal: classified.refusal }
    : { kind: 'unknown', reason: classified.reason, ...callId(traceOf(error).requestId) }
}

/** Stripe's id of a write's own call, as its outcome carries it: absent where there is none. */
export function callId(requestId: string | null): { requestId?: string } {
  return requestId === null ? {} : { requestId }
}

/** Stripe's id of a request that worked (`lastResponse` of stripe-node), when it has the shape. */
export function requestIdOf(answer: unknown): string | null {
  const last = (answer as { lastResponse?: { requestId?: unknown } } | null)?.lastResponse
  const id = RefusalRequestIdSchema.safeParse(last?.requestId)
  return id.success ? id.data : null
}

/**
 * Error codes that say the account is there and may not take card payments (#1290). Both are quoted
 * from https://docs.stripe.com/error-codes.md, read 12-25:
 * - `capability_not_active`: "Your account is missing the active capabilities required to access
 *   this endpoint."
 * - `testmode_charges_only`: "You can only make test charges."
 */
const ACCOUNT_RESTRICTED = new Set(['capability_not_active', 'testmode_charges_only'])

/**
 * What a restricted key without the permission is answered: the sandbox, 12-24 (`GET /v1/balance`,
 * 403). It is not on the error-codes page, so a permission refused with another code reads as `access`.
 */
const PERMISSION_MISSING = 'more_permissions_required'

/**
 * Why Stripe refused a read of an account, in the seam's words (`ACCESS_REFUSAL_REASONS`, #1290);
 * null when the failure says nothing about access. It is for the two access reads only: what a
 * payment step's refusal means is `classify`'s.
 */
export function accessRefusalReason(error: unknown): AccessRefusalReason | null {
  const e = asError(error)
  if (isUnknown(e)) return null
  if (e.code === PERMISSION_MISSING) return 'permission'
  if (e.code !== undefined && ACCOUNT_RESTRICTED.has(e.code)) return 'restricted'
  if (e.statusCode === 401 || e.statusCode === 403 || e.code === 'account_invalid') return 'access'
  return null
}

/**
 * The refusal a failed read carries (`PaymentReading`), without Stripe's words: the message of an
 * access refusal names the key's ending. Null when Stripe gave no definite "no".
 */
export function readRefusal(error: unknown): (PaymentRefusal & { detail: null }) | null {
  const e = asError(error)
  if (isUnknown(e)) return null
  const trace = traceOf(error)
  if (e.statusCode === 401 || e.statusCode === 403 || e.code === 'account_invalid') {
    return { code: 'access_lost', scope: 'account', detail: null, trace }
  }
  if (isMissing(error)) return { code: 'not_found', scope: 'payment', detail: null, trace }
  return null
}

/** The refusal of a read `step` makes first, when Stripe refused it for access; null for any other failure. */
export function accessRefusal(step: WriteStep, error: unknown): PaymentRefusal | null {
  const classified = classify(step, error)
  return classified.kind === 'refused' && classified.refusal.scope === 'account'
    ? classified.refusal
    : null
}

/** True for a read that found nothing: the object is not on this account, or does not exist. */
export function isMissing(error: unknown): boolean {
  const e = asError(error)
  return e.statusCode === 404 || e.code === 'resource_missing'
}
