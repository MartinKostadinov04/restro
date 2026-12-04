// #898 step 1, against "Restro Sandbox": does Stripe refuse a `receipt_email` on a manual-capture
// hold, and does the refusal name the field in `param`? For each address it records what Restro's
// own boundary says (`CreateHoldRequestSchema`, the gate this call goes through) and what Stripe
// answered, so the two can be compared. Skipped unless asked for, and never run in CI:
//
//   STRIPE_SANDBOX_CHECKS=run STRIPE_SANDBOX_ENV_FILE=<path of a .env file with the key> \
//     pnpm vitest run --project packages/payments/stripe src/testing/sandbox-receipt-email.test.ts
//
// `STRIPE_SECRET_KEY` must be a restricted sandbox key (`rk_test_`), or the run stops before any
// request. Every hold it makes is cancelled in the same test. The run prints `EVIDENCE` lines with
// request ids and the error's own fields, never a key: every address here is made up for the check,
// so no guest's address is ever printed.

import { loadEnvFile } from 'node:process'

import { CreateHoldRequestSchema, newId, providerRef } from '@restro/core'
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'

import { stripeKeyMode } from '../config'
import { classify, type StripeErrorLike } from '../errors'
import { PAYMENT_METADATA_KEY } from '../mapping'
import { STRIPE_API_VERSION } from '../provider'

const RUN = process.env.STRIPE_SANDBOX_CHECKS === 'run'
const ACCOUNT = process.env.STRIPE_HARNESS_ACCOUNT ?? 'acct_1UUjd8H6CXJeKV2v'

if (RUN && process.env.STRIPE_SANDBOX_ENV_FILE) loadEnvFile(process.env.STRIPE_SANDBOX_ENV_FILE)

function sandboxKey(): string {
  const key = process.env.STRIPE_SECRET_KEY ?? ''
  if (stripeKeyMode(key) !== 'test') throw new Error('STRIPE_SECRET_KEY is not a sandbox key')
  if (!key.startsWith('rk_test_')) throw new Error('STRIPE_SECRET_KEY is not a restricted key')
  return key
}

const on = { stripeAccount: ACCOUNT }

/** 254 characters: the longest address our own boundary takes (`z.email().max(254)`). */
const LONGEST = `${'a'.repeat(254 - '@example.com'.length)}@example.com`

const ADDRESSES: readonly { readonly what: string; readonly address: string }[] = [
  { what: 'a normal address (the control)', address: 'sandbox-check-898@example.com' },
  { what: 'not an address at all', address: 'not an address' },
  { what: 'no dot in the domain', address: 'sandbox-check-898@example' },
  { what: 'a domain that cannot resolve', address: 'sandbox-check-898@no-such-domain-898.invalid' },
  { what: 'the longest address, 254 characters', address: LONGEST },
  { what: 'an unusually long TLD', address: 'ab@example.toolongtldbutletters' },
  { what: 'a 70-character local part, over the RFC 64', address: `${'a'.repeat(70)}@example.com` },
  { what: 'the shortest address', address: 'a@b.cd' },
  { what: 'a 73-character domain label, over the DNS 63', address: `ab@${'d'.repeat(73)}.com` },
  { what: 'four 60-character domain labels', address: `ab@${`${'d'.repeat(60)}.`.repeat(4)}com` },
  { what: 'all capitals', address: 'AB@EXAMPLE.COM' },
  { what: 'a punycode domain', address: 'ab@xn--80ak6aa92e.com' },
  { what: 'dots in the local part', address: 'a.b.c.d@example.com' },
  { what: 'a trailing hyphen in the domain label', address: 'ab@example-.com' },
  { what: 'an apostrophe in the local part', address: "a'b@example.com" },
]

/** What Restro's own boundary says of an address on the call that places a hold. */
function ourBoundary(address: string): 'takes' | 'refuses' {
  const parsed = CreateHoldRequestSchema.safeParse({
    paymentId: newId('py'),
    accountRef: providerRef(ACCOUNT),
    amountMinor: 200,
    currency: 'EUR',
    idempotencyKey: 'boundary-check',
    description: 'boundary check',
    receiptEmail: address,
  })
  return parsed.success ? 'takes' : 'refuses'
}

function requestIdOf(answer: unknown): string {
  const of = answer as { lastResponse?: { requestId?: string }; requestId?: string }
  return of.lastResponse?.requestId ?? of.requestId ?? '?'
}

describe.skipIf(!RUN)('#898: a receipt_email Stripe may refuse', () => {
  const stripe = RUN
    ? new Stripe(sandboxKey(), {
        apiVersion: STRIPE_API_VERSION,
        maxNetworkRetries: 0,
        telemetry: false,
      })
    : (null as never)

  it.each(ADDRESSES)('$what', async ({ what, address }) => {
    const ours = `our boundary ${ourBoundary(address)} it`
    let created: Stripe.PaymentIntent | null = null
    let thrown: unknown = null
    try {
      created = await stripe.paymentIntents.create(
        {
          amount: 200,
          currency: 'eur',
          capture_method: 'manual',
          allowed_payment_method_types: ['card'],
          payment_method_options: { card: { request_three_d_secure: 'any' } },
          metadata: { [PAYMENT_METADATA_KEY]: newId('py') },
          description: 'sandbox check 898',
          receipt_email: address,
        },
        on,
      )
    } catch (error) {
      thrown = error
    }
    if (created !== null) {
      // The hold was made: read back what Stripe kept, then let it go.
      const read = await stripe.paymentIntents.retrieve(created.id, {}, on)
      console.log(
        [
          `EVIDENCE 898 | ${what} | ${ours} | Stripe created it`,
          `request ${requestIdOf(created)}`,
          created.id,
          `status ${created.status}`,
          `receipt_email kept=${read.receipt_email === address} length=${read.receipt_email?.length ?? 0}`,
        ].join(' | '),
      )
      const gone = await stripe.paymentIntents.cancel(created.id, {}, on)
      expect(gone.status).toBe('canceled')
      return
    }
    const e = thrown as StripeErrorLike
    const classified = classify('createHold', e)
    const param = e.param === undefined ? '(absent)' : e.param === '' ? '(empty)' : e.param
    console.log(
      [
        `EVIDENCE 898 | ${what} | ${ours} | Stripe refused it`,
        `request ${requestIdOf(e)}`,
        `status ${e.statusCode ?? '?'}`,
        `type ${e.rawType ?? '(none)'}`,
        `code ${e.code ?? '(none)'}`,
        `param ${param}`,
        `classified ${classified.kind === 'refused' ? classified.refusal.code : classified.kind}`,
        `detail quotes the address=${classified.kind === 'refused' && (classified.refusal.detail ?? '').includes(address)}`,
      ].join(' | '),
    )
  })
})
