// The simulated card provider as the capture tests watch it (#1290): what it was asked from the
// first capture on, a moment just before each capture, and captures that reach another account of
// the provider while every read still reaches the payment's own.

import type { PaymentProvider, ProviderRef } from '@restro/core'

export interface WatchedCaptures {
  /** Called just before each capture reaches the provider. */
  readonly before?: () => void
  /** The account every capture is made at instead of the one it names. */
  readonly at?: ProviderRef
}

/** `provider`, watched: `calls` names every method called, the first capture and after. */
export function watchedProvider(provider: PaymentProvider, captures: WatchedCaptures = {}) {
  const calls: string[] = []
  const watched = new Proxy(provider, {
    get(target, name) {
      const value = Reflect.get(target, name, target)
      if (typeof value !== 'function') return value
      if (name === 'capture') {
        return async (request: Parameters<PaymentProvider['capture']>[0]) => {
          calls.push('capture')
          captures.before?.()
          return provider.capture(
            captures.at === undefined ? request : { ...request, accountRef: captures.at },
          )
        }
      }
      return (...args: unknown[]) => {
        if (calls.length > 0) calls.push(String(name))
        return value.apply(target, args)
      }
    },
  })
  return { provider: watched, calls }
}
