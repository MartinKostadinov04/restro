// The simulated card provider as the capture tests watch it (#1290): what it was asked from the
// first capture on, a moment just before each capture, captures that reach another account of the
// provider while every read still reaches the payment's own, and card payments no read can tell of.

import type { PaymentProvider, ProviderRef } from '@restro/core'

const PROOF_READS: ReadonlySet<string | symbol> = new Set([
  'readPlatform',
  'readAccess',
  'readConnection',
  'readRefundAccess',
])

export interface WatchedCaptures {
  /** Called, and waited for, just before each capture reaches the provider, with its card payment. */
  readonly before?: (paymentRef: string) => unknown
  /** The account a capture is made at instead of the one it names: every one's, or by card payment. */
  readonly at?: ProviderRef | ((paymentRef: string) => ProviderRef | undefined)
  /** The card payments whose reads tell nothing, from the first capture on. */
  readonly unreadable?: (paymentRef: string) => boolean
}

/**
 * `provider`, watched: `calls` names every method called, the first capture and after, and
 * `captured` the card payment of each capture. The reads that prove a refused access (#1290) are
 * no part of the payment's own steps and run beside them, so `calls` leaves them out.
 */
export function watchedProvider(provider: PaymentProvider, captures: WatchedCaptures = {}) {
  const calls: string[] = []
  const captured: string[] = []
  const watched = new Proxy(provider, {
    get(target, name) {
      const value = Reflect.get(target, name, target)
      if (typeof value !== 'function') return value
      if (name === 'capture') {
        return async (request: Parameters<PaymentProvider['capture']>[0]) => {
          const paymentRef = request.paymentRef.provider
          calls.push('capture')
          captured.push(paymentRef)
          await captures.before?.(paymentRef)
          const at = typeof captures.at === 'function' ? captures.at(paymentRef) : captures.at
          return provider.capture(at === undefined ? request : { ...request, accountRef: at })
        }
      }
      if (name === 'readPayment') {
        return async (...args: Parameters<PaymentProvider['readPayment']>) => {
          if (calls.length === 0) return provider.readPayment(...args)
          calls.push('readPayment')
          if (captures.unreadable?.(args[1].provider)) {
            return { complete: false, reason: 'the reading told nothing' }
          }
          return provider.readPayment(...args)
        }
      }
      return (...args: unknown[]) => {
        if (calls.length > 0 && !PROOF_READS.has(name)) calls.push(String(name))
        return value.apply(target, args)
      }
    },
  })
  return { provider: watched, calls, captured }
}
