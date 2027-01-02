// How the line "Why (who): reason" under a payment's ending reads (#1290), in the Log, in a booking's
// history and in End of night. Which reason it is comes from the server (`paymentWhy`): a code with
// no approved word gives no line there and never reaches this.
import type { WhoView } from '@/server/tonight/who'

/** A message by its key, in the `tonight` namespace, as the Log's sentences take it. */
type Say = (key: string, values?: Record<string, string | number>) => string

/**
 * The reasons that stay true of a payment or a card that was charged after it was let go, or whose
 * outcome nobody knows (#1290). Each says who let it go, or why Restro did, and nothing about the
 * money. Every other reason has no line there, one core starts to store included, until it is
 * checked against how core stores it and added here.
 */
const TRUE_ONCE_CHARGED: readonly string[] = [
  // Someone's own act. A table's cancel is drawn only where the Log proves whose it was.
  'cancelled',
  'withdrawn',
  // Restro let it go because paying was stopped.
  'paying_paused',
  // The provider refused Restro, or Restro's access was removed.
  'access_refused',
  'access_removed',
  'access_removed_on_till',
]

/** Whether the reason could be untrue of this payment or card, as it was charged or may have been. */
export function untrueOnceCharged(state: string | null, reason: string): boolean {
  return (
    (state === 'captured' || state === 'outcome_unknown') && !TRUE_ONCE_CHARGED.includes(reason)
  )
}

/**
 * The state a prepayment's Log entry is worded by (#1290). A newer one let go because an earlier
 * card of the booking was charged after all has its own words, and one never held has only the
 * neutral ones (null): the usual words of both say that nothing was taken.
 */
export function prepaymentMove(toState: string | null, reason: string | null): string | null {
  if (reason !== 'charged_before') return toState
  return toState === 'released' ? 'charged_before' : null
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
