// How the line "Why (who): reason" under a payment's ending reads (#1290), in the Log, in a booking's
// history and in End of night. Which reason it is comes from the server (`paymentWhy`): a code with
// no approved word gives no line there and never reaches this.
import type { WhoView } from '@/server/tonight/who'

/** A message by its key, in the `tonight` namespace, as the Log's sentences take it. */
type Say = (key: string, values?: Record<string, string | number>) => string

/** Stored when a hold, or the time to pay, ended, however it ended: worded `pr_expired` (#1290). */
const NOT_COMPLETED: readonly string[] = ['expired', 'hold_expired']

/**
 * Whether "the card payment wasn't completed" (`pr_expired`) would be untrue of this payment or
 * card: it was charged after it was let go, or nobody knows yet whether it was (#1290).
 */
export function completedOrUnknown(state: string | null, reason: string): boolean {
  return NOT_COMPLETED.includes(reason) && (state === 'captured' || state === 'outcome_unknown')
}

/** Who the line names. `person` is whoever did it, by name. */
export type WhyNamed = 'guest' | 'source' | 'provider' | 'restro' | 'person'

export interface WhyWord {
  readonly key: string
  readonly who: WhyNamed | null
}

/** A drawn reason: its message key and who it names. Nothing here identifies the payment. */
export interface PayWhy extends WhyWord {
  /** The provider's display name, or null when it is not known. */
  readonly provider: string | null
  /** The provider's refusal code, one of the connector contract's, for `pw_code` alone. */
  readonly code?: string
  /** Who it was, where `who` is `person` and it is known. */
  readonly by?: WhoView
}

export interface WhySpeaker {
  readonly say: Say
  /** The till's name, as every sentence names it. */
  readonly source: string
  /** A person's words. */
  readonly who: (by: WhoView) => string
}

/** The line's words. Who is left out where it is not known: never a guess. */
export function payWhyText(why: PayWhy, { say, source, who }: WhySpeaker): string {
  const reason = say(why.key, {
    provider: why.provider ?? say('pb_provider_none'),
    source,
    code: why.code ?? '',
  })
  const named = {
    guest: () => say('lg_why_guest'),
    source: () => source,
    provider: () => why.provider,
    restro: () => say('lg_restro'),
    person: () => (why.by === undefined ? null : who(why.by)),
  }
  const name = why.who === null ? null : named[why.who]()
  return name === null
    ? say('lg_why_plain', { reason })
    : say('lg_why_frame', { who: name, reason })
}
