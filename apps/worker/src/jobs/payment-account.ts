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
// It says too whether paying is stopped at the venue, and so whether money that is still to be taken
// waits (#1290, D214 number 11).
//
// The venue's breaker (`./payment-breaker.ts`) judges the venue's own account, so a call to any
// other account goes to the provider without it.

import {
  accessRemovedAt,
  type PaymentProvider,
  type PaymentReading,
  type PaymentWriteOutcome,
  type ProviderRef,
  payingStopped,
  providerRef,
} from '@restro/core'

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

/** What the payment jobs lend to tell a payment nothing says the account of (`accountUnrecorded`). */
export interface AccountUnrecordedKit {
  account(): Promise<{
    readonly providerKind: string
    readonly accountRef: string | null
    readonly checks: unknown
  } | null>
  latestStep(step: 'createHold'): Promise<unknown>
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

/**
 * What a payment's `attempting` row came to. A capture core refused is not recorded, and the call is
 * not made: Restro will never charge the payment (`stopped`), or paying is stopped at the venue now
 * (`paying_stopped`, D214 number 11).
 */
export type StepRecorded = 'recorded' | 'stopped' | 'paying_stopped'

/** What a refused `payment.step` says of a capture, or null for a refusal about something else. */
export function captureRefused(code: string | null): Exclude<StepRecorded, 'recorded'> | null {
  if (code === 'capture_stopped') return 'stopped'
  return code === 'paying_stopped' ? code : null
}

/** What the venue's row says of taking payments now. */
interface PayingNow {
  readonly state: string
  readonly payingPausedAt: Date | null
}

/** What the payment jobs lend to tell whether a capture waits, bound to the job's payment. */
export interface CaptureWaitKit {
  account(): Promise<
    (PayingNow & { readonly providerKind: string; readonly accountRef: string | null }) | null
  >
  accountGone(payment: PaymentKept): Promise<boolean>
}

/** The account a payment keeps, or one card of a group payment. */
type PaymentKept = Pick<PaymentAtProvider, 'providerKind' | 'providerAccountRef'>

/**
 * True while paying is stopped at the account that would be asked for the money, and it can work
 * again: no capture is asked for then. Money that has to be taken in the end (a bill already closed on
 * the POS, a booking's prepayment) waits, with no attempt recorded and no call; the recovery's tick
 * looks again. Any other payment is let go instead (core's `payment.stop_capture`).
 * - Never at an account Restro was removed from: that one never comes back (connecting again makes a
 *   new one), so waiting would only hide the money. A removal pauses the venue too, so it is asked
 *   first.
 * - A payment at an account the venue used earlier is not the venue's pause's concern.
 */
export async function captureWaits(kit: CaptureWaitKit, payment: PaymentKept): Promise<boolean> {
  if (await kit.accountGone(payment)) return false
  const now = await kit.account()
  if (now === null || now.providerKind !== payment.providerKind) return false
  const kept = payment.providerAccountRef
  return (kept === null || kept === now.accountRef) && payingStopped(now)
}

/**
 * True while a hold may stand for the payment, nothing says at which account, and Restro's access to
 * the venue's account is removed: core then keeps on the payment why it can't be ended by itself
 * (`account_unrecorded`, #1290). One whose hold was never asked for ends as always. Where the venue
 * has connected another account since, nothing tells that this payment is a removed one's.
 */
export async function accountUnrecorded(
  kit: AccountUnrecordedKit,
  payment: PaymentAtProvider,
): Promise<boolean> {
  if (payment.providerAccountRef !== null) return false
  if (payment.providerPaymentRef === null && (await kit.latestStep('createHold')) === null) {
    return false
  }
  const now = await kit.account()
  if (now === null || now.accountRef === null) return false
  return accessRemovedAt(now, { providerKind: payment.providerKind, accountRef: now.accountRef })
}

/**
 * The provider's own id of one call it answered (#1290), for the payment's record of the step; null
 * where it gave none or did not answer. Never for anything a person reads.
 */
export function callIdOf(
  answer: PaymentWriteOutcome<unknown> | PaymentReading<unknown>,
): string | null {
  if ('refusal' in answer) return answer.refusal?.trace?.requestId ?? null
  return ('requestId' in answer ? answer.requestId : undefined) ?? null
}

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
