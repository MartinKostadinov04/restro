// The two access reads and what a refused reading carries (#1290), offline: a fake fetch answers as
// the sandbox did on 12-24 (a removed, a closed and a healthy account, and a key without the
// permission). The conformance suite's check does the same against the sandbox once it is recorded.
import {
  newId,
  PAYMENT_ANSWER_SCHEMAS,
  PaymentIdSchema,
  type PaymentReading,
  providerRef,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import { createStripeProvider } from './provider'

const ACCOUNT = providerRef('acct_1Venue')
const PAYMENT = providerRef('pi_3Test')
/** What Stripe's message of a refusal looks like: it names the key's ending. */
const MESSAGE = "The provided key 'sk_test_fa**********************ke99' does not have access"

const KEY = 'sk_test_fake0'
const REFUND_KEY = 'rk_test_fake1'

type Answer = { status: number; body: unknown } | 'no answer'
type Asked = { method: string; path: string; account: string | null }

const good = (body: unknown): Answer => ({ status: 200, body })
const refusal = (status: number, code?: string): Answer => ({
  status,
  body: { error: { type: 'invalid_request_error', message: MESSAGE, ...(code ? { code } : {}) } },
})

function stripeAnswering(
  answer: Answer | ((path: string) => Answer),
  options: { refundKey?: string } = {},
) {
  const asked: Asked[] = []
  /** Which of the two keys each request was made with, in order. */
  const keys: ('platform' | 'refund' | 'other')[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input as Request).url)
    asked.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      account: new Headers(init?.headers).get('stripe-account'),
    })
    const bearer = new Headers(init?.headers).get('authorization')
    keys.push(
      bearer === `Bearer ${KEY}`
        ? 'platform'
        : bearer === `Bearer ${REFUND_KEY}`
          ? 'refund'
          : 'other',
    )
    const now = typeof answer === 'function' ? answer(url.pathname) : answer
    if (now === 'no answer') throw new TypeError('fetch failed')
    return Response.json(now.body, {
      status: now.status,
      headers: { 'request-id': 'req_test1' },
    })
  }
  return { asked, keys, stripe: createStripeProvider({ env: 'test', key: KEY, fetch, ...options }) }
}

const facts = { call: 'GET /v1/account', requestId: 'req_test1' }

describe('the control read', () => {
  it("reads Restro's own account, naming no venue", async () => {
    const { asked, stripe } = stripeAnswering(good({ id: 'acct_1Restro', object: 'account' }))
    const answer = await stripe.readPlatform()
    expect(answer).toEqual({
      answer: 'good',
      platformRef: providerRef('acct_1Restro'),
      status: 200,
      ...facts,
    })
    expect(PAYMENT_ANSWER_SCHEMAS.readPlatform.safeParse(answer).success).toBe(true)
    expect(asked).toEqual([{ method: 'GET', path: '/v1/account', account: null }])
  }, 60_000)

  it('is refused for a key Stripe does not take (401)', async () => {
    const { stripe } = stripeAnswering(refusal(401, 'platform_api_key_expired'))
    expect(await stripe.readPlatform()).toEqual({
      answer: 'refused',
      why: 'access',
      status: 401,
      code: 'platform_api_key_expired',
      ...facts,
    })
  }, 60_000)
})

describe('the acting read', () => {
  it('names the venue as the account it is made for, and changes nothing', async () => {
    const { asked, stripe } = stripeAnswering(good({ id: 'acct_1Venue', object: 'account' }))
    expect(await stripe.readAccess(ACCOUNT)).toEqual({ answer: 'good', status: 200, ...facts })
    expect(asked).toEqual([{ method: 'GET', path: '/v1/account', account: 'acct_1Venue' }])
  }, 60_000)

  it.each([
    ['a removed or a closed account', 403, 'account_invalid', 'access'],
    ['a refusal without a code', 403, undefined, 'access'],
    ['a key without the permission', 403, 'more_permissions_required', 'permission'],
    ['an account without its active capabilities', 403, 'capability_not_active', 'restricted'],
    ['an account that is not set up for real charges', 400, 'testmode_charges_only', 'restricted'],
  ] as const)(
    'tells %s apart (%s %s)',
    async (_who, status, code, why) => {
      const { stripe } = stripeAnswering(refusal(status, code))
      const answer = await stripe.readAccess(ACCOUNT)
      expect(answer).toEqual({ answer: 'refused', why, status, code: code ?? null, ...facts })
      expect(PAYMENT_ANSWER_SCHEMAS.readAccess.safeParse(answer).success).toBe(true)
      // The message names the key's ending: nothing of it leaves the package.
      expect(JSON.stringify(answer)).not.toContain('ke99')
    },
    60_000,
  )

  it.each([
    ['no answer', 'no answer', null],
    ['a server error', refusal(500), 500],
    ['a rate limit', refusal(429, 'rate_limit'), 429],
    ['a not-found', refusal(404, 'resource_missing'), 404],
    ['a bad request', refusal(400), 400],
  ] as const)(
    'concludes nothing from %s',
    async (_what, given, status) => {
      const { stripe } = stripeAnswering(given)
      expect(await stripe.readAccess(ACCOUNT)).toMatchObject({ answer: 'unknown', status })
    },
    60_000,
  )
})

describe("the account's own reading", () => {
  const account = { id: 'acct_1Venue', object: 'v2.core.account', display_name: null }

  it('says closed only when Stripe answers closed: true', async () => {
    const read = async (closed: unknown) => {
      const { stripe } = stripeAnswering(good({ ...account, configuration: null, closed }))
      return stripe.readConnection(ACCOUNT)
    }
    const closed = await read(true)
    expect(closed).toMatchObject({
      complete: true,
      value: { canTakePayments: false, closed: true },
    })
    expect(PAYMENT_ANSWER_SCHEMAS.readConnection.safeParse(closed).success).toBe(true)
    for (const other of [false, null, undefined]) {
      const answer = await read(other)
      expect(answer.complete && 'closed' in answer.value).toBe(false)
    }
  }, 60_000)

  it('is a not-found of the payment scope for a removed account (404), never a lost access', async () => {
    const { stripe } = stripeAnswering(refusal(404, 'not_found'))
    expect(await stripe.readConnection(ACCOUNT)).toMatchObject({
      complete: false,
      refusal: { code: 'not_found', scope: 'payment', detail: null, trace: { status: 404 } },
    })
  }, 60_000)
})

describe('a payment read refused for access', () => {
  const reads: [
    string,
    (s: ReturnType<typeof createStripeProvider>) => Promise<PaymentReading<unknown>>,
  ][] = [
    ['readPayment', (s) => s.readPayment(ACCOUNT, PAYMENT)],
    ['findByPaymentId', (s) => s.findByPaymentId(ACCOUNT, PaymentIdSchema.parse(newId('py')))],
  ]
  it.each(reads)(
    "%s carries the code and the request id, and nothing of Stripe's words",
    async (step, run) => {
      const { stripe } = stripeAnswering(refusal(403, 'account_invalid'))
      const answer = await run(stripe)
      expect(answer).toMatchObject({
        complete: false,
        refusal: {
          code: 'access_lost',
          scope: 'account',
          detail: null,
          trace: { status: 403, code: 'account_invalid', requestId: 'req_test1' },
        },
      })
      const schema = PAYMENT_ANSWER_SCHEMAS[step as 'readPayment' | 'findByPaymentId']
      expect(schema.safeParse(answer).success).toBe(true)
      expect(JSON.stringify(answer)).not.toContain('ke99')
    },
    60_000,
  )

  it('is refused the same when the charge behind the payment is what Stripe refuses', async () => {
    const intent = {
      id: 'pi_3Test',
      object: 'payment_intent',
      amount: 500,
      amount_capturable: 500,
      amount_received: 0,
      currency: 'eur',
      status: 'requires_capture',
      metadata: {},
      latest_charge: 'ch_3Test',
    }
    const { stripe } = stripeAnswering((path) =>
      path.startsWith('/v1/charges') ? refusal(403, 'account_invalid') : good(intent),
    )
    expect(await stripe.readPayment(ACCOUNT, PAYMENT)).toMatchObject({
      complete: false,
      refusal: { code: 'access_lost', scope: 'account' },
    })
  }, 60_000)

  it.each(reads)(
    '%s without an answer carries no refusal',
    async (_step, run) => {
      const { stripe } = stripeAnswering('no answer')
      const answer = await run(stripe)
      expect(answer.complete).toBe(false)
      expect('refusal' in answer).toBe(false)
    },
    60_000,
  )
})

describe('the control read with the refund key', () => {
  type WithRefundRead = { readRefundAccess?: () => Promise<unknown> }

  it("reads Restro's own account with the refund key, naming no venue", async () => {
    const { asked, keys, stripe } = stripeAnswering(
      good({ id: 'acct_1Restro', object: 'account' }),
      {
        refundKey: REFUND_KEY,
      },
    )
    expect(await (stripe as WithRefundRead).readRefundAccess?.()).toEqual({
      answer: 'good',
      platformRef: providerRef('acct_1Restro'),
      status: 200,
      ...facts,
    })
    expect(asked).toEqual([{ method: 'GET', path: '/v1/account', account: null }])
    expect(keys).toEqual(['refund'])
  }, 60_000)

  it('is refused for a refund key Stripe does not take (401)', async () => {
    const { stripe } = stripeAnswering(refusal(401, 'api_key_expired'), { refundKey: REFUND_KEY })
    expect(await (stripe as WithRefundRead).readRefundAccess?.()).toEqual({
      answer: 'refused',
      why: 'access',
      status: 401,
      code: 'api_key_expired',
      ...facts,
    })
  }, 60_000)

  it('with no refund key asks nothing and concludes nothing', async () => {
    const { asked, stripe } = stripeAnswering(refusal(401, 'api_key_expired'))
    expect(await (stripe as WithRefundRead).readRefundAccess?.()).toMatchObject({
      answer: 'unknown',
      requestId: null,
    })
    expect(asked).toEqual([])
  }, 60_000)
})

describe('the paying calls, named for whoever counts their refusals', () => {
  type Call = {
    accountRef: unknown
    call: string
    outcome: string
    code: string | null
    requestId: string | null
  }
  type Stripe = ReturnType<typeof createStripeProvider>
  type Reporting = { reportingTo?: (listener: (call: Call) => void) => Stripe }

  async function heard(answer: Answer, ask: (stripe: Stripe) => Promise<unknown>) {
    const calls: Call[] = []
    const { asked, stripe } = stripeAnswering(answer)
    const told = (stripe as Reporting).reportingTo?.((call) => calls.push(call)) ?? stripe
    await ask(told).catch(() => undefined)
    return { calls, asked }
  }

  it('names a refused call in its general form: no payment stands in it', async () => {
    const { calls, asked } = await heard(refusal(403, 'account_invalid'), (stripe) =>
      stripe.readPayment(ACCOUNT, PAYMENT),
    )
    expect(asked[0]?.path).toBe(`/v1/payment_intents/${PAYMENT.provider}`)
    expect(calls).toEqual([
      {
        accountRef: ACCOUNT,
        call: 'GET /v1/payment_intents/:id',
        outcome: 'refused',
        code: 'account_invalid',
        requestId: 'req_test1',
      },
    ])
  }, 60_000)

  it('hears neither a refusal of one payment nor a call nobody answered', async () => {
    for (const answer of [refusal(402, 'card_declined'), refusal(404, 'resource_missing')]) {
      expect((await heard(answer, (stripe) => stripe.readPayment(ACCOUNT, PAYMENT))).calls).toEqual(
        [],
      )
    }
    expect(
      (await heard('no answer', (stripe) => stripe.readPayment(ACCOUNT, PAYMENT))).calls,
    ).toEqual([])
  }, 60_000)
})
