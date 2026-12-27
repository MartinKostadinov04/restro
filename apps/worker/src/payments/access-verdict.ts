// What the three reads prove after a provider refused Restro's access to a venue's account (#1290,
// D214): the judging table, in its order, as one pure function. `access-proof.ts` asks and acts.
//
// The control read asks for Restro's own account: only when it is good does a refusal at the venue's
// account say anything about the venue. Then two reads of the venue's account: the account's own
// record (the one place that says `closed`) and one made as the account, which is what a payment
// needs. No answer proves nothing.

import type { AccountAccess, ConnectionStatus, PaymentReading, PlatformAccess } from '@restro/core'

export interface AccessReads {
  readonly control: PlatformAccess
  /** Restro's own account as stored when the venue connected; null where it was never read. */
  readonly storedPlatformRef: string | null
  /** The two reads of the venue's account; null until the control read says they are worth asking. */
  readonly venue: {
    readonly account: PaymentReading<ConnectionStatus>
    readonly acting: AccountAccess
  } | null
}

export type AccessVerdict =
  /** Restro's own account answers as it should: ask the venue's. */
  | { readonly kind: 'ask_venue' }
  /** A read that says nothing (no answer, an outage): nothing is concluded. */
  | { readonly kind: 'unproven' }
  /** Everything answers: the refusal was about one call, or is over. */
  | { readonly kind: 'all_good' }
  /** Restro's key may not make one call: no venue is at fault and none pauses. */
  | {
      readonly kind: 'permission_missing'
      readonly call: string
      readonly requestId: string | null
    }
  /** The provider does not take Restro's key, or takes it as another account's. */
  | { readonly kind: 'restro_key' }
  /** The venue closed its account, for good. */
  | { readonly kind: 'closed' }
  /** Restro is refused at the venue's account, and no reading says why. */
  | { readonly kind: 'access_refused' }
  /** The account is there and may not take card payments: the account's own reading says so. */
  | { readonly kind: 'restricted'; readonly reading: ConnectionStatus | null }

/** The first row of the table that fits. */
export function judgeAccess(reads: AccessReads): AccessVerdict {
  const { control, storedPlatformRef, venue } = reads
  if (control.answer === 'unknown') return { kind: 'unproven' }
  if (control.answer === 'refused') {
    return control.why === 'permission'
      ? { kind: 'permission_missing', call: control.call, requestId: control.requestId }
      : { kind: 'restro_key' }
  }
  if (storedPlatformRef !== null && control.platformRef.provider !== storedPlatformRef) {
    return { kind: 'restro_key' }
  }
  if (venue === null) return { kind: 'ask_venue' }
  const { account, acting } = venue
  // Only the account's own record says it: never a refusal, a missing account or a timeout.
  if (account.complete && account.value.closed === true) return { kind: 'closed' }
  if (acting.answer === 'good') return { kind: 'all_good' }
  if (acting.answer === 'unknown') return { kind: 'unproven' }
  switch (acting.why) {
    case 'permission':
      return { kind: 'permission_missing', call: acting.call, requestId: acting.requestId }
    case 'restricted':
      return { kind: 'restricted', reading: account.complete ? account.value : null }
    case 'access':
      return { kind: 'access_refused' }
  }
}
