// The "card payments are stopped" flag and the "Card payment needs a look" mark (#1290), as every
// staff panel is told them: core's answers with the provider's name in place of its kind.
import type { CardsStopped, EndedAnswer, PaymentLook, PaymentLookKind } from '@restro/core/service'

import { providerDisplayName } from '@/connectors/notices'

/** The flag as a panel draws it. */
export interface PayingFlagView {
  readonly state: CardsStopped['problem']
  /** The provider's name; null where it has none here (the flag has words for that). */
  readonly provider: string | null
  /** The POS's name; null for a venue with none. */
  readonly source: string | null
  /** The person may connect payments, on their own sign-in: a shared device never offers it. */
  readonly canReconnect: boolean
}

/** The flag of a venue whose card payments are stopped, for this person. */
export function payingFlagOf(
  stopped: CardsStopped,
  who: {
    readonly source: string | null
    readonly canReconnect: boolean
  },
): PayingFlagView {
  return {
    state: stopped.problem,
    provider: providerDisplayName(stopped.providerKind),
    source: who.source,
    canReconnect: who.canReconnect,
  }
}

/** One thing to look at: what is true of the payment, and the name of the provider it was made at. */
export interface LookView {
  readonly look: PaymentLookKind
  readonly provider: string | null
  /** What the provider answered of a table's payment after it had ended, which picks the line. */
  readonly answer?: EndedAnswer
}

export const looksView = (looks: readonly PaymentLook[]): readonly LookView[] =>
  looks.map(({ look, providerKind, answer }) => ({
    look,
    provider: providerDisplayName(providerKind),
    ...(answer === undefined ? {} : { answer }),
  }))
