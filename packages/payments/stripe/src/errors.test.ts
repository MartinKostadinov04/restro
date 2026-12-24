import { describe, expect, it } from 'vitest'

import {
  type Classified,
  classify,
  detailOf,
  type StripeErrorLike,
  traceOf,
  type WriteStep,
} from './errors'

// Errors shaped as stripe-node 23 raises them: `type` is its class name, `rawType` Stripe's own
// error type (stripe/esm/Error.js). The codes are the ones the sandbox answered (10-26).

function apiError(
  statusCode: number,
  code?: string,
  extra: Partial<StripeErrorLike> = {},
): StripeErrorLike {
  return {
    type: 'StripeInvalidRequestError',
    rawType: 'invalid_request_error',
    statusCode,
    ...(code === undefined ? {} : { code }),
    message: `Stripe said ${code ?? statusCode}`,
    ...extra,
  }
}

function intent(status: string, cancellation_reason: string | null = null) {
  return {
    id: 'pi_1',
    object: 'payment_intent',
    status,
    amount: 1050,
    amount_capturable: 0,
    amount_received: status === 'succeeded' ? 1050 : 0,
    currency: 'eur',
    cancellation_reason,
  }
}

function code(step: WriteStep, error: unknown): string {
  const classified: Classified = classify(step, error)
  return classified.kind === 'refused' ? classified.refusal.code : classified.kind
}

describe('classify', () => {
  it('reads a timeout, a lost connection, a 5xx, a 409 and a rate limit as unknown', () => {
    const timeout = { type: 'StripeConnectionError', message: 'Request aborted due to timeout' }
    for (const error of [
      timeout,
      apiError(500),
      apiError(502),
      apiError(409, 'idempotency_key_in_use'),
      apiError(429, 'rate_limit'),
      apiError(400, 'lock_timeout'),
      'not even an object',
    ]) {
      for (const step of ['createHold', 'capture', 'release'] as const) {
        expect(code(step, error)).toBe('unknown')
      }
    }
  })

  // https://docs.stripe.com/error-low-level.md: "424 External Dependency Failed: The request
  // couldn't be completed due to a failure in a dependency external to Stripe." It does not say
  // that nothing happened, so no write reads it as a refusal (#1290).
  it('reads a 424, a failure outside Stripe, as unknown on every write', () => {
    for (const step of ['createHold', 'capture', 'release', 'refundLine'] as const) {
      expect(classify(step, apiError(424))).toMatchObject({ kind: 'unknown' })
      expect(classify(step, apiError(424, 'payment_intent_unexpected_state'))).toMatchObject({
        kind: 'unknown',
      })
    }
  })

  it('says when Stripe answered a server error it stored for the key (D127 3.15)', () => {
    const replayed = apiError(500, undefined, {
      type: 'StripeAPIError',
      rawType: 'api_error',
      headers: { 'idempotent-replayed': 'true' },
    })
    const classified = classify('capture', replayed)
    expect(classified.kind).toBe('unknown')
    expect(classified.kind === 'unknown' && classified.reason).toContain('stored for this key')
    const first = classify('capture', apiError(500))
    expect(first.kind === 'unknown' && first.reason).not.toContain('stored for this key')
  })

  it('maps the refusals the sandbox gave', () => {
    const idempotency = {
      type: 'StripeIdempotencyError',
      rawType: 'idempotency_error',
      statusCode: 400,
      message: 'Keys for idempotent requests can only be used with the same parameters',
    }
    expect(code('createHold', idempotency)).toBe('key_reused')
    expect(code('capture', apiError(404, 'resource_missing'))).toBe('not_found')
    expect(code('capture', apiError(400, 'amount_too_large'))).toBe('amount_above_hold')
    expect(code('createHold', apiError(400, 'amount_too_small'))).toBe('amount_too_small')
    expect(code('capture', apiError(401))).toBe('access_lost')
    expect(code('capture', apiError(403))).toBe('access_lost')
    expect(code('capture', apiError(400, 'charge_expired_for_capture'))).toBe('hold_expired')
  })

  it('puts an account-wide refusal on the account, every other on the payment', () => {
    const lost = classify('capture', apiError(401))
    expect(lost.kind === 'refused' && lost.refusal.scope).toBe('account')
    const missing = classify('capture', apiError(404, 'resource_missing'))
    expect(missing.kind === 'refused' && missing.refusal.scope).toBe('payment')
  })

  it("reads a payment in the wrong state from the error's payment intent", () => {
    const wrong = (status: string, reason: string | null = null) =>
      apiError(400, 'payment_intent_unexpected_state', { payment_intent: intent(status, reason) })
    expect(code('capture', wrong('succeeded'))).toBe('already_captured')
    expect(code('release', wrong('succeeded'))).toBe('already_captured')
    expect(code('capture', wrong('canceled'))).toBe('not_held')
    expect(code('capture', wrong('canceled', 'automatic'))).toBe('hold_expired')
    expect(code('capture', wrong('requires_payment_method'))).toBe('not_held')
    expect(code('release', wrong('canceled'))).toBe('already_released')
    expect(code('capture', apiError(400, 'payment_intent_unexpected_state'))).toBe('not_held')
  })

  it('reads any other definite no as a refused capture, or a step Stripe does not do', () => {
    expect(code('capture', apiError(402, 'card_declined'))).toBe('capture_refused')
    expect(code('release', apiError(400))).toBe('not_supported')
    expect(code('prepareDomain', apiError(400, 'parameter_invalid'))).toBe('not_supported')
  })
})

describe('classify an invalid request field', () => {
  const invalid = (extra: Partial<StripeErrorLike> = {}) =>
    apiError(400, 'email_invalid', { param: 'receipt_email', ...extra })

  it('reads a refused field as request_invalid on every step but capture', () => {
    for (const step of ['createHold', 'release', 'refundLine'] as const) {
      expect(code(step, invalid())).toBe('request_invalid')
    }
    const classified = classify('createHold', invalid())
    expect(classified).toMatchObject({ refusal: { code: 'request_invalid', scope: 'payment' } })
  })

  it('keeps a capture refused for a field as capture_refused', () => {
    expect(code('capture', invalid())).toBe('capture_refused')
  })

  it('reads an invalid request without a param as not_supported, as before', () => {
    expect(code('createHold', apiError(400, 'parameter_invalid'))).toBe('not_supported')
    expect(code('createHold', invalid({ param: undefined }))).toBe('not_supported')
    expect(code('createHold', invalid({ param: '' }))).toBe('not_supported')
  })

  it('needs the invalid_request_error type from Stripe', () => {
    expect(code('createHold', invalid({ rawType: 'card_error' }))).toBe('not_supported')
  })

  it.each(['capability_not_active', 'payment_method_unactivated', 'sepa_unsupported_account'])(
    'keeps %s as not_supported, param or not',
    (accountCode) => {
      expect(
        code('createHold', apiError(400, accountCode, { param: 'payment_method_types' })),
      ).toBe('not_supported')
      expect(code('createHold', apiError(400, accountCode))).toBe('not_supported')
    },
  )

  it('lets every named code win over a param', () => {
    const withParam = (statusCode: number, c: string) =>
      apiError(statusCode, c, { param: 'amount' })
    expect(code('createHold', withParam(400, 'amount_too_small'))).toBe('amount_too_small')
    expect(code('createHold', withParam(404, 'resource_missing'))).toBe('not_found')
    expect(code('capture', withParam(400, 'amount_too_large'))).toBe('amount_above_hold')
    expect(code('refundLine', withParam(400, 'amount_too_large'))).toBe('amount_above_remaining')
    expect(code('refundLine', withParam(400, 'charge_disputed'))).toBe('not_eligible')
    expect(code('release', withParam(400, 'charge_already_captured'))).toBe('already_captured')
    expect(code('createHold', withParam(400, 'account_invalid'))).toBe('access_lost')
    expect(
      code('createHold', {
        type: 'StripeIdempotencyError',
        rawType: 'idempotency_error',
        statusCode: 400,
        param: 'x',
      }),
    ).toBe('key_reused')
  })
})

describe('detailOf', () => {
  it("keeps Stripe's type, status, code and message, without a secret, within 500 characters", () => {
    const error = apiError(400, 'parameter_invalid', {
      message: `bad key sk_live_${'X1y2'.repeat(6)} and pi_1_secret_abc ${'x'.repeat(600)}`,
    })
    const detail = detailOf(error)
    expect(detail.startsWith('invalid_request_error 400 parameter_invalid bad key [key]')).toBe(
      true,
    )
    expect(detail).not.toContain('X1y2')
    expect(detail).not.toContain('secret_abc')
    expect(detail.length).toBeLessThanOrEqual(500)
  })
})

describe('traceOf', () => {
  it('keeps the type, status, code and request id of a permission error', () => {
    const error: StripeErrorLike = {
      type: 'StripePermissionError',
      rawType: 'invalid_request_error',
      statusCode: 403,
      code: 'secret_key_required',
      requestId: 'req_AbC123xyz',
      message: 'nope',
    }
    expect(traceOf(error)).toEqual({
      type: 'invalid_request_error',
      status: 403,
      code: 'secret_key_required',
      requestId: 'req_AbC123xyz',
    })
    const classified = classify('refundLine', error)
    expect(classified.kind === 'refused' && classified.refusal.trace).toEqual(traceOf(error))
  })

  it('falls back to the request id header and the class name, and to null for the rest', () => {
    expect(
      traceOf({ type: 'StripePermissionError', headers: { 'request-id': 'req_Hd1' } }),
    ).toEqual({ type: 'StripePermissionError', status: null, code: null, requestId: 'req_Hd1' })
  })

  it('carries neither an address nor a key from the message', () => {
    const key = ['sk', 'live', 'AbCdEf1234567890'].join('_')
    const secret = ['pi_1', 'secret', 'Zz9'].join('_')
    const error = apiError(400, 'parameter_invalid', {
      message: `bad email guest.name@example.com, key ${key}, ${secret}`,
      requestId: 'req_Ok1',
    })
    const text = JSON.stringify(traceOf(error))
    expect(text).not.toContain('@')
    expect(text).not.toContain('AbCdEf')
    expect(text).not.toContain('Zz9')
  })

  it('turns malformed or hostile values into null', () => {
    const key = ['sk', 'test', 'AbCdEf1234567890'].join('_')
    const hostile: StripeErrorLike = {
      type: 'guest.name@example.com',
      rawType: key,
      statusCode: 70_000,
      code: 'this is a sentence with guest.name@example.com',
      requestId: `req_${'a'.repeat(65)}`,
    }
    expect(traceOf(hostile)).toEqual({ type: null, status: null, code: null, requestId: null })
    expect(
      traceOf({ rawType: 'whsec_abc', code: 'rk_live_abc', requestId: 'sk_live_abc' }),
    ).toEqual({ type: null, status: null, code: null, requestId: null })
    expect(traceOf(null)).toEqual({ type: null, status: null, code: null, requestId: null })
  })
})
