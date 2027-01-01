// What the Paying section draws (#109 reads it; the screens are #116): the venue's payment account
// as the platform stores it, and what paying still waits for (D125 2.3). Reads only; plain data safe
// for the browser: it carries no provider id, no key and no onboarding link (rule 3).
import {
  type AccountState,
  type Can,
  type CheckStanding,
  CURRENCIES,
  type Currency,
  type LegalDetails,
  type PayingCheck,
  type PayingMissing,
  type PaymentMode,
  proves,
  readModules,
  readPayingSettings,
} from '@restro/core'
import {
  readPayFirstOverview,
  readPayingConnection,
  readPayingOffer,
  readPaymentTableBoard,
} from '@restro/core/service'
import type { Venue } from '@restro/db'

import { providerOf } from '../../connectors/providers'
import { getPool } from '../db'
import { tillLabelOfVenue } from '../tables/service'

/** One check as the section lists it. */
export interface PayingCheckView {
  readonly check: PayingCheck
  readonly passed: boolean
  /** `owner`: the owner ticks it; `provider` and `venue` are read by Restro. */
  readonly source: CheckStanding['source']
}

/**
 * The "Pay first" card (#216): the venue's item default, whether pay first applies at every table,
 * and how many areas and tables have a choice of their own.
 */
export interface PayFirstCard {
  readonly itemMode: PaymentMode
  readonly applies: boolean
  readonly overrides: number
}

/** Everything the Paying section draws about the account. */
export interface PayingView {
  readonly venueId: string
  /** Null: the venue never pressed Connect. */
  readonly state: AccountState | null
  readonly accountName: string | null
  /** The four checks in D125's order; paying is on only when all pass. */
  readonly checks: readonly PayingCheckView[]
  readonly missing: readonly PayingMissing[]
  /**
   * The bars with Guest tables and no Payment table (D194 §7), by name; null for the tables with no
   * bar. Empty once each has one, and where the POS takes no payments. The same hint the Table
   * manager shows.
   */
  readonly barsWithoutPaymentTable: readonly (string | null)[]
  /** True only when the account is connected and every check passes. */
  readonly payingOn: boolean
  /** Why paying is paused on a lost account: "Reconnect" is offered. */
  readonly lostReason: 'access_removed' | 'account_closed' | 'account_restricted' | null
  /** Connect, disconnect and the owner's ticks (`account.connect`). */
  readonly canConnect: boolean
  /** The smallest card payment (`account.minimum`). */
  readonly canMinimum: boolean
  /** The venue's legal details (`account.legal`). */
  readonly canLegal: boolean
  /** "Pay first" for the venue (`account.pay_first`). */
  readonly canPayFirst: boolean
  /** The smallest card payment the owner chose (#104), minor units, or null for the provider's. */
  readonly minCardMinor: number | null
  /** The provider's smallest card payment in the venue's currency, minor units. */
  readonly providerMinimumMinor: number
  /** The venue's currency. */
  readonly currency: string
  /** The name that fills `{provider}`. */
  readonly provider: string
  /** The POS's name that fills `{source}`. */
  readonly source: string
  /** A POS serving the venue puts a tip on the same receipt. */
  readonly tips: boolean
  /** The venue's legal details (#198), or null until all four are filled in. */
  readonly legal: LegalDetails | null
  /**
   * The "Pay first" card, or null where it is not shown: no POS of the venue declares
   * `firstItemsOpenBill`, or card payments are not on (connecting, details missing, disconnected).
   * The saved choices are kept meanwhile (#216).
   */
  readonly payFirst: PayFirstCard | null
  /** The signed-in person's email, for the password again. */
  readonly email: string
  /**
   * The venue takes song requests (#883, D189): the two lines this screen says about them — the
   * exception to the emails tick, and the public-details tick — are drawn only for such a venue,
   * because for any other they are noise. One pure read of the venue's own settings, no new query.
   */
  readonly songRequests: boolean
  /**
   * Ask the owner whether the venue's public details at the provider are complete (#883, D189 point
   * 5a) — `needsPublicDetails` below says when. A note the owner alone can give: nothing reads it
   * back from the provider, and it is in no readiness check, so this holds nothing up either way.
   */
  readonly publicDetailsNeeded: boolean
}

/**
 * Whether to ask the owner for the venue's public details at the provider (#883, D189 point 5a).
 *
 * It is a note and no part of readiness, so it is asked for whether card payments are on or not;
 * like the ticks that are checks, it goes once the owner has given it. It waits for an account to
 * exist, though: with no row at all `tickCheck` refuses the tick (`account_missing`), and in the two
 * states where the row survives without a connection — left, and lost access — the reset that the
 * next connect does would wipe the tick without the owner knowing. There are also no public details
 * to go and complete until the owner is in the provider's own forms, which is what `connecting` is.
 */
export function needsPublicDetails(input: {
  readonly songRequests: boolean
  readonly publicDetailsTicked: boolean
  readonly state: AccountState | null
}): boolean {
  return (
    input.songRequests &&
    !input.publicDetailsTicked &&
    (input.state === 'connecting' || input.state === 'connected')
  )
}

/** The venue's Paying view. */
export async function loadPayingView(input: {
  readonly tenantId: string
  readonly can: Can<'account.see'>
  readonly venue: Venue
  readonly canConnect: boolean
  readonly canMinimum: boolean
  readonly canLegal: boolean
  readonly canPayFirst: boolean
  readonly email: string
}): Promise<PayingView> {
  const here = { tenantId: input.tenantId, venueId: input.venue.id }
  if (!proves(input.can, 'account.see', here)) throw new Error('the proof is for another venue')
  const connection = await readPayingConnection(getPool(), input.tenantId, input.venue.id)
  const { readiness } = connection
  const currency = CURRENCIES.find((c): c is Currency => c === input.venue.currency) ?? 'EUR'
  const provider = providerOf(connection.providerKind)
  const songRequests = readModules(input.venue.settings).song_requests
  const [offer, source, payFirst] = await Promise.all([
    readPayingOffer(getPool(), input.tenantId, input.venue.id),
    tillLabelOfVenue(getPool(), input.tenantId, input.venue.id),
    readPayFirstOverview(getPool(), input.can, input.venue.settings),
  ])
  const barsWithoutPaymentTable =
    offer.offered && readiness.missing.includes('paymentTables')
      ? (await readPaymentTableBoard(getPool(), input.tenantId, input.venue.id)).queuesMissing.map(
          (queue) => queue.barName,
        )
      : []
  return {
    venueId: input.venue.id,
    state: connection.state,
    accountName: connection.accountName,
    checks: readiness.checks.map(({ check, passed, source }) => ({ check, passed, source })),
    missing: readiness.missing,
    barsWithoutPaymentTable,
    payingOn: readiness.on,
    lostReason: connection.state === 'lost_access' ? connection.checks.lostReason : null,
    canConnect: input.canConnect,
    canMinimum: input.canMinimum,
    canLegal: input.canLegal,
    canPayFirst: input.canPayFirst,
    minCardMinor: readPayingSettings(input.venue.settings).minCardMinor,
    providerMinimumMinor: provider?.minimumMinor(currency) ?? 0,
    currency: input.venue.currency,
    provider: provider?.label ?? connection.providerKind ?? '',
    source: source ?? '',
    tips: offer.tips,
    legal: connection.legal,
    payFirst: payFirst.possible
      ? {
          itemMode: payFirst.settings.itemMode,
          applies: payFirst.settings.applies,
          overrides: payFirst.overrides,
        }
      : null,
    email: input.email,
    songRequests,
    publicDetailsNeeded: needsPublicDetails({
      songRequests,
      publicDetailsTicked: connection.checks.ticks.publicDetails !== null,
      state: connection.state,
    }),
  }
}
