// `receipt_email` on a hold Stripe makes (#883; D189 points 1, 2 and 5a, refining D125 §3.7).
//
// What this package is told is **an address or nothing**. It is never told what kind of payment it
// is making, and there is no song-shaped branch in it: `receiptEmail` rides on the create request
// like `description` does. So the two things worth proving here are exactly these — the address
// reaches Stripe's own `receipt_email` parameter when the platform sends one, and the parameter is
// **absent from the form body** (not empty, not the word `null`) when it does not.
//
// Who may send one is decided above this package and is proved there: `apps/worker`'s own
// `receipt-email-kinds.test.ts` walks every payment kind.
//
// No customer is created either way (D125 §3.7 keeps that whole): asserted below, because a
// `receipt_email` on an intent is the one place a future change might reach for a Customer.
//
// A small in-memory stand-in for `POST /v1/payment_intents` answers, so this needs no network and
// no recording (the same approach as `group-payment.test.ts`, kept to the one call under test).
import { newId, providerRef } from '@restro/core'
import { beforeEach, describe, expect, it } from 'vitest'

import { createStripeProvider } from './provider'

const VENUE = providerRef('acct_1Venue')
const NOW_S = 1_793_000_000

interface Asked {
  readonly path: string
  readonly body: URLSearchParams
}

let asked: Asked[]
let provider: ReturnType<typeof createStripeProvider>

beforeEach(() => {
  asked = []
  let made = 0
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const body = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
    asked.push({ path: url.pathname, body })
    made += 1
    const id = `pi_test_${made}`
    return Response.json({
      id,
      object: 'payment_intent',
      status: 'requires_payment_method',
      amount: Number(body.get('amount') ?? 0),
      amount_capturable: 0,
      amount_received: 0,
      capture_method: 'manual',
      currency: body.get('currency') ?? 'eur',
      created: NOW_S,
      metadata: {},
      client_secret: `${id}_secret_test`,
      last_payment_error: null,
      cancellation_reason: null,
      latest_charge: null,
    })
  }
  provider = createStripeProvider({
    env: 'test',
    key: 'sk_test_fake0',
    fetch: fetchStub,
    now: () => new Date(NOW_S * 1000),
  })
})

/** One hold, with an address or without: everything else about the request is the same. */
async function hold(receiptEmail?: string) {
  const paymentId = newId('py')
  const outcome = await provider.createHold({
    paymentId,
    accountRef: VENUE,
    amountMinor: 500,
    currency: 'EUR',
    idempotencyKey: `${paymentId}:hold`,
    description: 'Test Bar',
    ...(receiptEmail === undefined ? {} : { receiptEmail }),
  })
  expect(outcome.kind).toBe('done')
  const create = asked.find((one) => one.path === '/v1/payment_intents')
  expect(create).toBeDefined()
  return create as Asked
}

describe("Stripe's receipt_email on a hold (#883)", () => {
  it('sends the address the request carries, and makes no customer', async () => {
    const create = await hold('guest@example.com')
    expect(create.body.get('receipt_email')).toBe('guest@example.com')
    expect(create.body.has('customer')).toBe(false)
    expect(create.body.get('capture_method')).toBe('manual')
  })

  it('leaves the parameter out altogether where the request carries none', async () => {
    const create = await hold()
    expect(create.body.has('receipt_email')).toBe(false)
    // Not an empty string and not the word `null` under another name, either.
    expect([...create.body.keys()].filter((key) => /receipt/i.test(key))).toEqual([])
    expect(create.body.has('customer')).toBe(false)
  })

  it('refuses an address that is not one, rather than passing it on', async () => {
    const paymentId = newId('py')
    await expect(
      provider.createHold({
        paymentId,
        accountRef: VENUE,
        amountMinor: 500,
        currency: 'EUR',
        idempotencyKey: `${paymentId}:hold`,
        description: 'Test Bar',
        // The boundary's own schema, the same one the platform parses with.
        receiptEmail: 'not an address' as string,
      }),
    ).rejects.toThrow()
    expect(asked).toEqual([])
  })
})
