// Which refusals start the proof of a refused access (#1290): a hold, a capture, a release and a
// payment read refused for the whole account, and nothing else.

import type { PaymentProvider, PaymentRefusal } from '@restro/core'
import { providerRef } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { watchedProvider } from './payment-breaker'

const refusal = (scope: PaymentRefusal['scope']): PaymentRefusal => ({
  code: 'capture_refused',
  scope,
  detail: null,
})

const WRITES = ['createHold', 'capture', 'release'] as const
const READS = ['findByPaymentId', 'readPayment'] as const
const NEVER = ['refundLine', 'readRefunds', 'readNoticeSubject', 'readConnection'] as const
const ACCOUNT = providerRef('acct_venue')

/** A provider whose every call gives `answer`, and what the watched one was told to prove. */
function watched(answer: () => Promise<unknown>) {
  const provider = new Proxy({} as PaymentProvider, { get: () => answer })
  const proven: string[] = []
  const fed: boolean[] = []
  const calls = watchedProvider(
    provider,
    async (ok) => fed.push(ok),
    (accountRef) => proven.push(accountRef),
  ) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  const call = (name: string) => {
    const reads = name.startsWith('read') || name.startsWith('find')
    return calls[name]?.(...(reads ? [ACCOUNT, 'ref'] : [{ accountRef: ACCOUNT }]))
  }
  return { call, proven, fed }
}

const refusedWrite = (scope: PaymentRefusal['scope']) => async () => ({
  kind: 'refused',
  refusal: refusal(scope),
})
const refusedRead = (scope: PaymentRefusal['scope']) => async () => ({
  complete: false,
  reason: 'refused',
  refusal: refusal(scope),
})

describe('what starts the proof of a refused access (#1290)', () => {
  it.each(WRITES)(
    '%s refused for the account starts it, and still answers the step',
    async (name) => {
      const { call, proven, fed } = watched(refusedWrite('account'))
      expect(await call(name)).toMatchObject({ kind: 'refused' })
      expect(proven).toEqual(['acct_venue'])
      // The provider answered: the breaker counts no failed call.
      expect(fed).toEqual([true])
    },
  )

  it.each(READS)('%s refused for the account starts it', async (name) => {
    const { call, proven } = watched(refusedRead('account'))
    expect(await call(name)).toMatchObject({ complete: false })
    expect(proven).toEqual(['acct_venue'])
  })

  it.each(NEVER)('%s never does', async (name) => {
    const answer = name === 'refundLine' ? refusedWrite('account') : refusedRead('account')
    const { call, proven } = watched(answer)
    await call(name)
    expect(proven).toEqual([])
  })

  it('a refusal of one payment never does: a declined card says nothing about the account', async () => {
    for (const name of WRITES) {
      const { call, proven } = watched(refusedWrite('payment'))
      await call(name)
      expect(proven).toEqual([])
    }
    for (const name of READS) {
      const { call, proven } = watched(refusedRead('payment'))
      await call(name)
      expect(proven).toEqual([])
    }
  })

  it('an outage never does', async () => {
    const lost = watched(async () => ({ kind: 'unknown', detail: 'timeout' }))
    await lost.call('capture')
    const threw = watched(async () => {
      throw new Error('down')
    })
    await expect(threw.call('capture')).rejects.toThrow('down')
    expect([...lost.proven, ...threw.proven]).toEqual([])
  })
})
