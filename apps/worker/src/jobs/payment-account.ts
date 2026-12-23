// Which account at the provider is asked about a payment, and what a "not found" from it proves
// (#1287). A venue has one account row (`payment_accounts`), and a venue that removed Restro's access
// and connected again has another account in it. A payment stays at the account its hold was asked
// at, which `payment.step` writes on the payment before that call (`provider_account_ref`).
//
// - The payment keeps its account: that account is asked, whatever the venue's row says now, and
//   when it says it has no such payment, there is none.
// - It keeps none (a payment from before the column) and no hold was ever asked for: nothing is asked.
// - It keeps none and a hold may stand: the venue's account at the payment's provider is asked. What
//   it has of the payment counts; that it has nothing proves nothing, because the hold may have been
//   asked at another account.
//
// The venue's breaker (`./payment-breaker.ts`) judges the venue's own account, so a call to any
// other account goes to the provider without it.

import { type PaymentProvider, type ProviderRef, providerRef } from '@restro/core'

/** What the payment itself says of where it stands. */
export interface PaymentAtProvider {
  readonly providerKind: string
  readonly providerAccountRef: string | null
  readonly providerPaymentRef: string | null
}

/** What the payment jobs lend to answer it, bound to the job's payment. */
export interface PaymentAccountKit {
  /** The venue's account as it stands now. */
  account(): Promise<{ readonly providerKind: string; readonly accountRef: string | null } | null>
  latestStep(step: 'createHold'): Promise<unknown>
  /** The provider, each call fed to the breaker of the venue's account. */
  provider(kind: string): PaymentProvider
  /** The provider with no breaker behind it. */
  unwatchedProvider(kind: string): PaymentProvider
}

export type AccountToAsk =
  | {
      readonly kind: 'ask'
      readonly provider: PaymentProvider
      readonly accountRef: ProviderRef
      /** Whether "no such payment" from this account proves that no hold stands. */
      readonly notFoundIsProof: boolean
    }
  /** No hold was ever asked for, so there is nothing to ask about. */
  | { readonly kind: 'never_asked' }
  /** A hold may stand, and there is no account to ask about it. */
  | { readonly kind: 'none' }

/** The account to ask about this payment's hold: to find, read, take or release it. */
export async function accountToAsk(
  kit: PaymentAccountKit,
  payment: PaymentAtProvider,
): Promise<AccountToAsk> {
  const kept = payment.providerAccountRef
  if (
    kept === null &&
    payment.providerPaymentRef === null &&
    (await kit.latestStep('createHold')) === null
  ) {
    return { kind: 'never_asked' }
  }
  const now = await kit.account()
  const current = now?.providerKind === payment.providerKind ? now.accountRef : null
  const asked = kept ?? current
  if (asked === null) return { kind: 'none' }
  return {
    kind: 'ask',
    provider:
      asked === current
        ? kit.provider(payment.providerKind)
        : kit.unwatchedProvider(payment.providerKind),
    accountRef: providerRef(asked),
    notFoundIsProof: kept !== null,
  }
}
