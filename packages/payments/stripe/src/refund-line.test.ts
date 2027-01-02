// The one refund Restro makes (`refundLine`, the 11-18 refund decision, 148) on Stripe, with a fake
// fetch (no key, no network, nothing recorded): the payment is read with the platform's key, the
// refund is made with the refund-only key alone, on the venue's account, by the refund row's id as
// the idempotency key and stamped with it; a payment Restro did not make, one not captured, an amount
// above what is left, and a missing refund key all refuse before any refund request; Stripe's own
// refusals and timeouts read as refused and unknown. A payment that cannot be read is never refunded:
// a read refused for access is that refusal, every other failed read stays unknown.
import { idSchema, newId, providerRef } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { checkStripeRefundKey, StripeConfigError } from './config'
import { createStripeProvider } from './provider'

const ACCOUNT = providerRef('acct_1Test')
const PAYMENT = providerRef('pi_3Test')
const PLATFORM_KEY = 'sk_test_platform0'
const REFUND_KEY = 'rk_test_refund0'

const paymentId = newId('py')
const refundId = newId('rf')

interface Asked {
  readonly method: string
  readonly path: string
  readonly auth: string | null
  readonly account: string | null
  readonly idempotency: string | null
  readonly body: URLSearchParams
}

interface Scenario {
  /** What GET /v1/payment_intents/:id answers instead of the payment; `timeout` never answers. */
  readonly read?: { readonly status: number; readonly body: unknown } | 'timeout'
  /** What GET /v1/disputes answers instead of an empty list. */
  readonly disputes?: { readonly status: number; readonly body: unknown }
  readonly status?: string
  readonly metadata?: Record<string, string> | null
  readonly amount?: number
  readonly received?: number
  readonly amountRefunded?: number
  /** What POST /v1/refunds answers: a refund object, or `{ status, error }`. */
  readonly refund?: unknown
  readonly throws?: boolean
}

function fakeStripe(scenario: Scenario = {}, options: { refundKey?: string | null } = {}) {
  const asked: Asked[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url)
    const headers = new Headers(init?.headers)
    asked.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      auth: headers.get('authorization'),
      account: headers.get('stripe-account'),
      idempotency: headers.get('idempotency-key'),
      body: new URLSearchParams(typeof init?.body === 'string' ? init.body : ''),
    })
    if (url.pathname === '/v1/refunds' && init?.method === 'POST') {
      if (scenario.throws === true) throw new TypeError('network down')
      const answer = scenario.refund as { status?: number; error?: unknown } | undefined
      if (answer?.error !== undefined) {
        return Response.json({ error: answer.error }, { status: answer.status ?? 400 })
      }
      return Response.json(
        answer ?? {
          id: 're_line1',
          object: 'refund',
          amount: 600,
          status: 'succeeded',
          payment_intent: 'pi_3Test',
          metadata: { restro_refund: refundId },
        },
      )
    }
    if (url.pathname === '/v1/payment_intents/pi_3Test') {
      if (scenario.read === 'timeout') {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })
      }
      if (scenario.read !== undefined) {
        return Response.json(scenario.read.body, {
          status: scenario.read.status,
          headers: { 'request-id': 'req_read1' },
        })
      }
      return Response.json({
        id: 'pi_3Test',
        object: 'payment_intent',
        status: scenario.status ?? 'succeeded',
        amount: scenario.amount ?? 2_000,
        amount_capturable: scenario.status === 'requires_capture' ? (scenario.amount ?? 2_000) : 0,
        amount_received:
          (scenario.status ?? 'succeeded') === 'succeeded'
            ? (scenario.received ?? scenario.amount ?? 2_000)
            : 0,
        currency: 'eur',
        metadata:
          scenario.metadata === null ? {} : (scenario.metadata ?? { restro_payment: paymentId }),
        latest_charge: {
          id: 'ch_3Test',
          object: 'charge',
          payment_intent: 'pi_3Test',
          amount_refunded: scenario.amountRefunded ?? 0,
        },
      })
    }
    if (url.pathname === '/v1/disputes') {
      if (scenario.disputes !== undefined) {
        return Response.json(scenario.disputes.body, {
          status: scenario.disputes.status,
          headers: { 'request-id': 'req_disputes1' },
        })
      }
      return Response.json({ object: 'list', data: [], has_more: false })
    }
    return Response.json(
      { error: { type: 'invalid_request_error', code: 'resource_missing' } },
      { status: 404 },
    )
  }
  const refundKey = options.refundKey === undefined ? REFUND_KEY : options.refundKey
  const stripe = createStripeProvider({
    env: 'test',
    key: PLATFORM_KEY,
    ...(refundKey === null ? {} : { refundKey }),
    fetch,
    ...(scenario.read === 'timeout' ? { timeoutMs: 20 } : {}),
  })
  return { asked, stripe }
}

const request = (amountMinor = 600, id = refundId) => ({
  accountRef: ACCOUNT,
  paymentRef: PAYMENT,
  paymentId,
  refundId: idSchema('rf').parse(id),
  amountMinor,
  idempotencyKey: id,
})

const refundRequests = (asked: readonly Asked[]) =>
  asked.filter((call) => call.path === '/v1/refunds')

describe('refundLine', () => {
  it('refunds a part of a captured payment of ours once, with the refund key, on the venue’s account', async () => {
    const { asked, stripe } = fakeStripe()
    expect(stripe.capabilities.lineRefund).toBe(true)
    const answer = await stripe.refundLine(request())
    expect(answer).toEqual({
      kind: 'done',
      result: {
        ref: providerRef('re_line1'),
        amountMinor: 600,
        failed: false,
        pending: false,
        restroRefundId: refundId,
      },
    })
    const made = refundRequests(asked)
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({
      method: 'POST',
      account: 'acct_1Test',
      // The refund row's id is the idempotency key, so a retry cannot pay twice.
      idempotency: refundId,
      auth: `Bearer ${REFUND_KEY}`,
    })
    expect(made[0]?.body.get('payment_intent')).toBe('pi_3Test')
    expect(made[0]?.body.get('amount')).toBe('600')
    // Stamped with our refund row, so a refund with no row of ours can be told from the venue's.
    expect(made[0]?.body.get('metadata[restro_refund]')).toBe(refundId)
  })

  it('uses the platform’s key for every read, and the refund key for the refund alone', async () => {
    const { asked, stripe } = fakeStripe()
    await stripe.refundLine(request())
    for (const call of asked) {
      expect(call.auth, `${call.method} ${call.path}`).toBe(
        call.path === '/v1/refunds' ? `Bearer ${REFUND_KEY}` : `Bearer ${PLATFORM_KEY}`,
      )
    }
  })

  it('offers nothing without a refund key: declared off, refused, and no request at all', async () => {
    const { asked, stripe } = fakeStripe({}, { refundKey: null })
    expect(stripe.capabilities.lineRefund).toBe(false)
    expect(await stripe.refundLine(request())).toMatchObject({
      kind: 'refused',
      refusal: { code: 'not_supported' },
    })
    expect(asked).toEqual([])
  })

  it('refuses a payment that is not captured, one Restro did not make, and one named another id', async () => {
    for (const scenario of [
      { status: 'requires_capture' },
      { status: 'canceled' },
      { metadata: null },
      { metadata: { restro_payment: newId('py') } },
    ] satisfies Scenario[]) {
      const { asked, stripe } = fakeStripe(scenario)
      expect(await stripe.refundLine(request()), JSON.stringify(scenario)).toMatchObject({
        kind: 'refused',
        refusal: { code: 'not_eligible' },
      })
      expect(refundRequests(asked), JSON.stringify(scenario)).toEqual([])
    }
  })

  it('refuses more than is left of the payment, before any refund request', async () => {
    const { asked, stripe } = fakeStripe({ amount: 2_000, amountRefunded: 1_500 })
    expect(await stripe.refundLine(request(600))).toMatchObject({
      kind: 'refused',
      refusal: { code: 'amount_above_remaining' },
    })
    expect(refundRequests(asked)).toEqual([])
    // exactly what is left goes through
    const ok = fakeStripe({ amount: 2_000, amountRefunded: 1_500 })
    expect(await ok.stripe.refundLine(request(500))).toMatchObject({ kind: 'done' })
  })

  it('reads Stripe’s own refusals as refused and a lost answer as unknown, never as done', async () => {
    const tooLarge = fakeStripe({
      refund: { status: 400, error: { type: 'invalid_request_error', code: 'amount_too_large' } },
    })
    expect(await tooLarge.stripe.refundLine(request())).toMatchObject({
      kind: 'refused',
      refusal: { code: 'amount_above_remaining' },
    })
    const lost = fakeStripe({ throws: true })
    expect(await lost.stripe.refundLine(request())).toMatchObject({ kind: 'unknown' })
    const server = fakeStripe({
      refund: { status: 500, error: { type: 'api_error', message: 'try again' } },
    })
    expect(await server.stripe.refundLine(request())).toMatchObject({ kind: 'unknown' })
  })

  // 401 for an invalid key: https://docs.stripe.com/error-low-level.md; `api_key_expired` and
  // `account_invalid`: https://docs.stripe.com/error-codes.md, which gives the last no status: the 403
  // is an assumption, and the code alone reads the same.
  it.each([
    [403, 'account_invalid', 'The account is invalid'],
    [400, 'account_invalid', 'The account is invalid'],
    [401, 'api_key_expired', `Expired API Key provided: ${PLATFORM_KEY}`],
  ])(
    'answers a read of the payment refused for access (%i %s) as that refusal, and refunds nothing',
    async (status, code, message) => {
      const { asked, stripe } = fakeStripe({
        read: { status, body: { error: { type: 'invalid_request_error', code, message } } },
      })
      const answer = await stripe.refundLine(request())
      expect(answer).toMatchObject({
        kind: 'refused',
        refusal: {
          code: 'access_lost',
          scope: 'account',
          // Restro's team is told the request Stripe refused.
          trace: { status, code, requestId: 'req_read1' },
        },
      })
      expect(JSON.stringify(answer)).not.toContain(PLATFORM_KEY)
      expect(refundRequests(asked)).toEqual([])
    },
  )

  it.each([
    [403, 'account_invalid', 'The account is invalid'],
    [401, 'api_key_expired', `Expired API Key provided: ${PLATFORM_KEY}`],
  ])(
    'answers a read of only the disputes refused for access (%i %s) as that refusal too, and refunds nothing',
    async (status, code, message) => {
      const { asked, stripe } = fakeStripe({
        disputes: { status, body: { error: { type: 'invalid_request_error', code, message } } },
      })
      const answer = await stripe.refundLine(request())
      expect(answer).toMatchObject({
        kind: 'refused',
        refusal: {
          code: 'access_lost',
          scope: 'account',
          trace: { status, code, requestId: 'req_disputes1' },
        },
      })
      expect(JSON.stringify(answer)).not.toContain(PLATFORM_KEY)
      expect(refundRequests(asked)).toEqual([])
    },
  )

  it.each([
    [500, { error: { type: 'api_error', message: 'try again' } }],
    [429, { error: { type: 'invalid_request_error', code: 'rate_limit' } }],
    [200, { object: 'not_a_list' }],
  ])(
    'stays unknown when the read of only the disputes fails for another reason (%i)',
    async (status, body) => {
      const { asked, stripe } = fakeStripe({ disputes: { status, body } })
      expect(await stripe.refundLine(request())).toMatchObject({ kind: 'unknown' })
      expect(refundRequests(asked)).toEqual([])
    },
  )

  it.each<[string, Scenario['read']]>([
    ['a 500', { status: 500, body: { error: { type: 'api_error', message: 'try again' } } }],
    ['a 409', { status: 409, body: { error: { type: 'invalid_request_error' } } }],
    ['a 424', { status: 424, body: { error: { type: 'api_error' } } }],
    [
      'a 429',
      { status: 429, body: { error: { type: 'invalid_request_error', code: 'rate_limit' } } },
    ],
    ['a 400 of the request', { status: 400, body: { error: { type: 'invalid_request_error' } } }],
    ['a payment it cannot read', { status: 200, body: { object: 'payment_intent' } }],
    ['no answer in time', 'timeout'],
  ])('stays unknown when the read of the payment gets %s, and refunds nothing', async (_, read) => {
    const { asked, stripe } = fakeStripe({ read })
    expect(await stripe.refundLine(request())).toMatchObject({ kind: 'unknown' })
    expect(asked.map((call) => call.path)).toEqual(['/v1/payment_intents/pi_3Test'])
  })

  it('refuses a payment that is not on the account as not refundable, and refunds nothing', async () => {
    const { asked, stripe } = fakeStripe({
      read: {
        status: 404,
        body: { error: { type: 'invalid_request_error', code: 'resource_missing' } },
      },
    })
    expect(await stripe.refundLine(request())).toMatchObject({
      kind: 'refused',
      refusal: { code: 'not_eligible' },
    })
    expect(refundRequests(asked)).toEqual([])
  })

  it('answers a refund Stripe holds as held, and one it failed as failed (#1398)', async () => {
    for (const status of ['pending', 'requires_action']) {
      const held = fakeStripe({
        refund: { id: 're_p', object: 'refund', amount: 600, status, metadata: {} },
      })
      expect(await held.stripe.refundLine(request()), status).toMatchObject({
        kind: 'done',
        result: { failed: false, pending: true },
      })
    }
    const failed = fakeStripe({
      refund: { id: 're_f', object: 'refund', amount: 600, status: 'failed', metadata: {} },
    })
    expect(await failed.stripe.refundLine(request())).toMatchObject({
      kind: 'done',
      result: { failed: true, pending: false },
    })
  })

  it('never carries a key in a refusal or a reason', async () => {
    const { stripe } = fakeStripe({
      refund: {
        status: 403,
        error: {
          type: 'invalid_request_error',
          code: 'api_key_expired',
          message: `Expired API Key provided: ${REFUND_KEY}`,
        },
      },
    })
    const answer = await stripe.refundLine(request())
    expect(JSON.stringify(answer)).not.toContain(REFUND_KEY)
    expect(JSON.stringify(answer)).not.toContain(PLATFORM_KEY)
  })
})

describe('the refund key', () => {
  it('must be a restricted key, a different one from the platform’s, and fit the environment', () => {
    expect(checkStripeRefundKey('test', REFUND_KEY, PLATFORM_KEY)).toBe(REFUND_KEY)
    expect(() => checkStripeRefundKey('test', 'sk_test_other0', PLATFORM_KEY)).toThrow(
      StripeConfigError,
    )
    expect(() => checkStripeRefundKey('test', 'rk_test_same0', 'rk_test_same0')).toThrow(
      StripeConfigError,
    )
    expect(() => checkStripeRefundKey('production', 'rk_test_refund0', 'rk_live_main0')).toThrow(
      StripeConfigError,
    )
    expect(() => checkStripeRefundKey('test', 'rk_live_refund0', PLATFORM_KEY)).toThrow(
      StripeConfigError,
    )
  })

  it('stops the provider at build when it is wrong, without naming the key', () => {
    let message = ''
    try {
      createStripeProvider({ env: 'test', key: PLATFORM_KEY, refundKey: 'sk_test_secret0' })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toBe('')
    expect(message).not.toContain('sk_test_secret0')
  })
})
