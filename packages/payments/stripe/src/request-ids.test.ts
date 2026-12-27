// Stripe's own id of each writing call (#1290), offline: what the worker keeps on the payment's step,
// so that Stripe's support can find the call. A fake fetch answers.
import { newId, PaymentIdSchema, providerRef } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { createStripeProvider } from './provider'

const account = providerRef('acct_1Venue')
const paymentId = PaymentIdSchema.parse(newId('py'))
const intent = (status: string, more: object = {}) => ({
  id: 'pi_3Test',
  object: 'payment_intent',
  status,
  amount: 1050,
  amount_capturable: 0,
  amount_received: status === 'succeeded' ? 1050 : 0,
  currency: 'eur',
  metadata: { restro_payment: paymentId },
  last_payment_error: null,
  latest_charge: null,
  ...more,
})
const refusal = (more: object) => ({
  error: { type: 'invalid_request_error', message: 'No.', ...more },
})

/** Every call is answered so, the first with id `req_1`, the next `req_2`; there is no dispute. */
function answering(status: number, body: unknown) {
  let calls = 0
  const fetch: typeof globalThis.fetch = async (input) => {
    calls += 1
    const url = String(input instanceof Request ? input.url : input)
    if (status === 0) throw new TypeError('fetch failed')
    const said = url.includes('/v1/disputes') ? { object: 'list', data: [], has_more: false } : body
    return Response.json(said, { status, headers: { 'request-id': `req_${calls}` } })
  }
  return createStripeProvider({ env: 'test', key: 'sk_test_fake0', fetch })
}

const base = { accountRef: account, paymentRef: providerRef('pi_3Test') }
const capture = (status: number, body: unknown) =>
  answering(status, body).capture({
    ...base,
    amountMinor: 1050,
    idempotencyKey: `${paymentId}:capture`,
  })
const release = (status: number, body: unknown) =>
  answering(status, body).release({
    ...base,
    idempotencyKey: `${paymentId}:release`,
  })

describe('the id of a writing call', () => {
  it('is on one that was done', async () => {
    expect(await capture(200, intent('succeeded'))).toMatchObject({
      kind: 'done',
      requestId: 'req_1',
    })
    expect(await release(200, intent('canceled'))).toMatchObject({
      kind: 'done',
      requestId: 'req_1',
    })
    const held = answering(200, intent('requires_payment_method', { client_secret: 'pi_3_secret' }))
    expect(
      await held.createHold({
        accountRef: account,
        paymentId,
        amountMinor: 1050,
        currency: 'EUR',
        description: 'Bill',
        idempotencyKey: `${paymentId}:hold`,
      }),
    ).toMatchObject({ kind: 'done', requestId: 'req_1' })
  }, 60_000)

  it('is in the trace of a refusal, and the call’s own where the hold was let go before', async () => {
    expect(await capture(402, refusal({ code: 'card_declined' }))).toMatchObject({
      kind: 'refused',
      refusal: { trace: { requestId: 'req_1' } },
    })
    const again = refusal({
      code: 'payment_intent_unexpected_state',
      payment_intent: intent('canceled'),
    })
    // Read back after it; whatever that read says, the id is of the release.
    expect(await release(400, again)).toMatchObject({ requestId: 'req_1' })
  }, 60_000)

  it('is on an answer that settles nothing, and on none where nobody answered', async () => {
    expect(await capture(500, refusal({}))).toMatchObject({ kind: 'unknown', requestId: 'req_1' })
    expect(await capture(200, { object: 'nothing Restro reads' })).toMatchObject({
      kind: 'unknown',
      requestId: 'req_1',
    })
    const silent = await capture(0, null)
    expect(silent).toMatchObject({ kind: 'unknown' })
    expect(silent).not.toHaveProperty('requestId')
  }, 60_000)
})
