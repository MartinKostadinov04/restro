// Why card payments in the app are stopped at a venue now (#115, #1290), in one place for every
// screen that says it: the account's own state first, then the cause of the provider's pause.

import { pauses, paymentAccounts, type ReadTx, venues } from '@restro/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import { type AccountChecks, readAccountChecks } from '../payment-connection'
import { serviceDate } from '../service-day'
import type { ServiceTx } from './definition'
import { accessPauseCause } from './pause-alerts'
import { pausesOfVenue } from './pause-scope'
import type { PayingConnection } from './payment-connection'

/**
 * - `lost`: Restro's access to the account was removed; `restricted`: the account cannot take card
 *   payments; `closed`: the account was closed for good, at the provider.
 * - `refused`: the provider refuses Restro's access and no removal came; `restro_key`: it refuses
 *   Restro's own key; `paused`: it does not answer.
 */
export type PayingProblem = 'paused' | 'lost' | 'restricted' | 'refused' | 'closed' | 'restro_key'

/** The rule, over an account already read. */
function payingProblemOf(account: {
  readonly state: string | null
  readonly checks: Pick<AccountChecks, 'lostReason'>
  readonly pausedAt: Date | null
  readonly breaker: unknown
}): PayingProblem | null {
  if (account.state === 'lost_access') {
    const reason = account.checks.lostReason
    if (reason === 'account_closed') return 'closed'
    return reason === 'account_restricted' ? 'restricted' : 'lost'
  }
  if (account.state !== 'connected' || account.pausedAt === null) return null
  const cause = accessPauseCause(account.breaker)
  if (cause === 'access_refused') return 'refused'
  return cause === 'restro_key' ? 'restro_key' : 'paused'
}

/** The problem with this connection, or null while card payments flow (or were never offered). */
export async function payingProblemAt(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
  connection: Pick<PayingConnection, 'state' | 'checks'>,
): Promise<PayingProblem | null> {
  if (connection.state !== 'connected') {
    return payingProblemOf({ ...connection, pausedAt: null, breaker: null })
  }
  const [account] = await tx
    .select({ pausedAt: paymentAccounts.payingPausedAt, breaker: paymentAccounts.breaker })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  return account === undefined ? null : payingProblemOf({ ...connection, ...account })
}

/** Card payments are stopped at the venue: what every staff panel's flag says (#1290). */
export interface CardsStopped {
  readonly problem: PayingProblem
  /** The kind of the venue's payment provider, for its name. */
  readonly providerKind: string
}

/** What one read tells a panel about the venue's card payments. */
export interface PayingNow {
  readonly providerKind: string
  /** The problem, as `payingProblemAt` says it. */
  readonly problem: PayingProblem | null
  /** The flag, or null: a pause Restro started itself stops more than cards, and says so alone. */
  readonly cardsStopped: CardsStopped | null
  /** The venue's service day now. */
  readonly today: string
}

/**
 * The venue's card payments for a panel that reads nothing else of them, in one statement; null at a
 * venue with no payment account. A panel asks it only where its own read found an account
 * (`hasPaymentAccount`), so a venue that takes no cards through Restro pays for no read.
 */
export async function readPayingNow(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  now: Date = new Date(),
): Promise<PayingNow | null> {
  const paused = tx
    .select({ one: sql`1` })
    .from(pauses)
    .where(
      and(
        pausesOfVenue(venueId),
        isNull(pauses.liftedAt),
        eq(pauses.restroStarted, true),
        inArray(pauses.scope, ['connection', 'venue']),
      ),
    )
  const [row] = await tx
    .select({
      providerKind: paymentAccounts.providerKind,
      state: paymentAccounts.state,
      checks: paymentAccounts.checks,
      pausedAt: paymentAccounts.payingPausedAt,
      breaker: paymentAccounts.breaker,
      restroPaused: sql<boolean>`exists ${paused}`,
      timezone: venues.timezone,
      dayEndsAt: venues.serviceDayEndsAt,
    })
    .from(paymentAccounts)
    .innerJoin(venues, eq(venues.id, paymentAccounts.venueId))
    .where(eq(paymentAccounts.venueId, venueId))
  if (row === undefined) return null
  const { providerKind } = row
  const problem = payingProblemOf({ ...row, checks: readAccountChecks(row.checks) })
  return {
    providerKind,
    problem,
    cardsStopped: problem === null || row.restroPaused ? null : { problem, providerKind },
    today: serviceDate(now, row.timezone, row.dayEndsAt),
  }
}

/** Whether the venue has a payment account, as a column of a read the panel makes anyway. */
export const hasPaymentAccount = (venueId: string) =>
  sql<boolean>`exists (select 1 from ${paymentAccounts} where ${paymentAccounts.venueId} = ${venueId})`
