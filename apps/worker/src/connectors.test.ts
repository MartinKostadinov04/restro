import { providerRef } from '@restro/core'
import { StripeConfigError } from '@restro/stripe'
import { describe, expect, it } from 'vitest'

import {
  hasPaymentProvider,
  paymentProviders,
  seededSimAccount,
  simulatedForms,
} from './connectors'

// Made-up keys of the right shape: no real key is ever in a test.
const TEST_KEY = `sk_test_${'A1b2C3d4'.repeat(4)}`
const LIVE_KEY = `rk_live_${'Z9y8X7w6'.repeat(4)}`

function refusal(env: NodeJS.ProcessEnv): StripeConfigError {
  try {
    paymentProviders(env)
  } catch (error) {
    if (error instanceof StripeConfigError) return error
    throw error
  }
  throw new Error('the configuration was accepted')
}

describe('paymentProviders (#107)', () => {
  it('builds no provider without a key', () => {
    expect(paymentProviders({}).size).toBe(0)
    expect(paymentProviders({ PAYMENTS_ENV: 'staging', STRIPE_SECRET_KEY: '' }).size).toBe(0)
  })

  it('builds the Stripe provider from a key that fits the environment', () => {
    const providers = paymentProviders({ PAYMENTS_ENV: 'development', STRIPE_SECRET_KEY: TEST_KEY })
    expect([...providers.keys()]).toEqual(['stripe'])
    expect(typeof providers.get('stripe')?.readNoticeSubject).toBe('function')
    expect(paymentProviders({ PAYMENTS_ENV: 'production', STRIPE_SECRET_KEY: LIVE_KEY }).size).toBe(
      1,
    )
  })

  it('stops on a live key outside production, a test key in production, a secret key in staging, or no environment', () => {
    for (const env of [
      { PAYMENTS_ENV: 'staging', STRIPE_SECRET_KEY: LIVE_KEY },
      { PAYMENTS_ENV: 'production', STRIPE_SECRET_KEY: TEST_KEY },
      { STRIPE_SECRET_KEY: TEST_KEY },
      // A secret key (sk_) as the platform's key in a deployed environment (#503).
      { PAYMENTS_ENV: 'staging', STRIPE_SECRET_KEY: TEST_KEY },
    ]) {
      const message = refusal(env).message
      expect(message).not.toContain(env.STRIPE_SECRET_KEY.slice(8))
    }
  })
})

describe('the refund key, STRIPE_REFUND_KEY (#1191)', () => {
  // Made-up keys of the right shape: a run of one letter, never a real key.
  const REFUND_KEY = `rk_test_${'Q'.repeat(24)}`
  const PLATFORM_RK = `rk_test_${'P'.repeat(24)}`
  const base = { PAYMENTS_ENV: 'development', STRIPE_SECRET_KEY: TEST_KEY }
  const lineRefund = (env: NodeJS.ProcessEnv) =>
    paymentProviders(env).get('stripe')?.capabilities.lineRefund

  it('counts an empty or blank refund key as unset: no line refund, and the worker starts', () => {
    expect(lineRefund(base)).toBe(false)
    for (const blank of ['', '   ', '\t', ' \n ']) {
      expect(lineRefund({ ...base, STRIPE_REFUND_KEY: blank })).toBe(false)
    }
  })

  it('takes a valid refund key, trimmed of stray spaces', () => {
    expect(lineRefund({ ...base, STRIPE_REFUND_KEY: REFUND_KEY })).toBe(true)
    expect(lineRefund({ ...base, STRIPE_REFUND_KEY: `  ${REFUND_KEY}  ` })).toBe(true)
    expect(lineRefund({ ...base, STRIPE_REFUND_KEY: `\t${REFUND_KEY}\n` })).toBe(true)
  })

  it('compares the trimmed key: the platform key with spaces round it is still the platform key', () => {
    const message = refusal({
      PAYMENTS_ENV: 'development',
      STRIPE_SECRET_KEY: PLATFORM_RK,
      STRIPE_REFUND_KEY: ` ${PLATFORM_RK} `,
    }).message
    expect(message).toContain('STRIPE_REFUND_KEY')
    expect(message).not.toContain('P'.repeat(8))
  })

  it('still refuses a wrong refund key, naming the setting and never the value', () => {
    for (const env of [
      // A secret key, not a restricted one.
      { ...base, STRIPE_REFUND_KEY: `sk_test_${'S'.repeat(24)}` },
      // Not a key at all.
      { ...base, STRIPE_REFUND_KEY: `refund${'N'.repeat(24)}` },
      // A live key outside production.
      { ...base, STRIPE_REFUND_KEY: `rk_live_${'L'.repeat(24)}` },
      // The platform's own key.
      {
        PAYMENTS_ENV: 'development',
        STRIPE_SECRET_KEY: PLATFORM_RK,
        STRIPE_REFUND_KEY: PLATFORM_RK,
      },
    ]) {
      const message = refusal(env).message
      expect(message).toContain('STRIPE_REFUND_KEY')
      expect(message).not.toContain(env.STRIPE_REFUND_KEY.slice(-8))
    }
  })

  it('leaves a platform-key refusal as it was: the refund key is not blamed', () => {
    const message = refusal({
      PAYMENTS_ENV: 'staging',
      STRIPE_SECRET_KEY: TEST_KEY,
      STRIPE_REFUND_KEY: REFUND_KEY,
    }).message
    expect(message).not.toContain('STRIPE_REFUND_KEY')
    expect(message).not.toContain(TEST_KEY.slice(8))
  })
})

describe('the platform key, STRIPE_SECRET_KEY, read like the refund key (#1191)', () => {
  it('counts a blank platform key as unset', () => {
    for (const blank of ['   ', '\t']) {
      const env = { PAYMENTS_ENV: 'development', STRIPE_SECRET_KEY: blank }
      expect(paymentProviders(env).size).toBe(0)
      expect(hasPaymentProvider(env)).toBe(false)
    }
  })

  it('trims a platform key with stray spaces', () => {
    const env = { PAYMENTS_ENV: 'development', STRIPE_SECRET_KEY: `  ${TEST_KEY}\n` }
    expect([...paymentProviders(env).keys()]).toEqual(['stripe'])
  })
})

describe('the simulated provider (#116)', () => {
  it('is built only with WORKER_PAYMENTS_SIM=on, and never in production', () => {
    expect(paymentProviders({ PAYMENTS_ENV: 'test' }).size).toBe(0)
    expect([
      ...paymentProviders({ PAYMENTS_ENV: 'test', WORKER_PAYMENTS_SIM: 'on' }).keys(),
    ]).toEqual(['sim-pay'])
    expect(() =>
      paymentProviders({ PAYMENTS_ENV: 'production', WORKER_PAYMENTS_SIM: 'on' }),
    ).toThrow()
  })

  it('knows the account WORKER_PAYMENTS_SIM_ACCOUNT names, so a restart keeps the demo paying', async () => {
    const providers = paymentProviders({
      PAYMENTS_ENV: 'development',
      WORKER_PAYMENTS_SIM: 'on',
      WORKER_PAYMENTS_SIM_ACCOUNT: 'simpay_club_biad',
      WORKER_PAYMENTS_SIM_ACCOUNT_NAME: 'Клуб Биад ЕООД',
    })
    const provider = providers.get('sim-pay')
    expect(provider).toBeDefined()
    await expect(provider?.readConnection(providerRef('simpay_club_biad'))).resolves.toMatchObject({
      complete: true,
      value: { canTakePayments: true, displayName: 'Клуб Биад ЕООД' },
    })
  })

  // The engine is one for the whole process (#398), so what a blank setting does cannot be read
  // off a later `paymentProviders` call: the decision itself is the thing to pin down.
  it('names no account when the setting is unset or blank, and trims what it does name', () => {
    expect(seededSimAccount({})).toBeNull()
    expect(seededSimAccount({ WORKER_PAYMENTS_SIM_ACCOUNT: '   ' })).toBeNull()
    expect(
      seededSimAccount({
        WORKER_PAYMENTS_SIM_ACCOUNT: ' simpay_club_biad ',
        WORKER_PAYMENTS_SIM_ACCOUNT_NAME: '  ',
      }),
    ).toEqual({ ref: 'simpay_club_biad', displayName: null })
    expect(
      seededSimAccount({
        WORKER_PAYMENTS_SIM_ACCOUNT: 'simpay_club_biad',
        WORKER_PAYMENTS_SIM_ACCOUNT_NAME: 'Клуб Биад ЕООД',
      }),
    ).toEqual({ ref: 'simpay_club_biad', displayName: 'Клуб Биад ЕООД' })
  })
})

describe('finishing the simulated provider’s form (#398)', () => {
  const sim = { PAYMENTS_ENV: 'test', WORKER_PAYMENTS_SIM: 'on' }
  const request = {
    venueId: 'vn_0000000000000000000000',
    accountRef: null,
    returnUrl: 'https://restro.test/venues/vn_1?tab=settings&section=paying&connection=return',
    refreshUrl: 'https://restro.test/venues/vn_1?tab=settings&section=paying&connection=refresh',
    idempotencyKey: 'connect:test:1',
  } as const

  it('offers nothing without the simulator switched on, and refuses production on its own', () => {
    expect(simulatedForms({ PAYMENTS_ENV: 'test' }).size).toBe(0)
    expect(() =>
      simulatedForms({ PAYMENTS_ENV: 'production', WORKER_PAYMENTS_SIM: 'on' }),
    ).toThrow()
    expect([...simulatedForms(sim).keys()]).toEqual(['sim-pay'])
  })

  it('finishes the account that the provider handed out, on the engine every caller shares', async () => {
    // The connection endpoint and the payment jobs each ask `paymentProviders()` for their
    // provider: both must reach the one engine, or a connected account would be unknown to the
    // payment that follows it.
    const forConnection = paymentProviders(sim).get('sim-pay')
    const forPayments = paymentProviders(sim).get('sim-pay')
    if (forConnection === undefined || forPayments === undefined) throw new Error('no provider')

    const started = await forConnection.startConnection(request)
    if (started.kind !== 'done') throw new Error('the connection did not start')
    const { accountRef } = started.result
    expect(await forPayments.readConnection(accountRef)).toMatchObject({
      value: { canTakePayments: false },
    })

    simulatedForms(sim).get('sim-pay')?.(accountRef)

    expect(await forPayments.readConnection(accountRef)).toMatchObject({
      value: { canTakePayments: true, missing: [] },
    })
  })
})
