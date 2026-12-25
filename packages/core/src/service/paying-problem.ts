// Why card payments in the app are stopped at a venue now (#115, #1290), in one place for every
// screen that says it: the account's own state first, then the cause of the provider's pause.

import { paymentAccounts } from '@restro/db'
import { eq } from 'drizzle-orm'
import type { ServiceTx } from './definition'
import { accessPauseCause } from './paying-pause'
import type { PayingConnection } from './payment-connection'

/**
 * - `lost`: Restro's access to the account was removed; `restricted`: the account cannot take card
 *   payments; `closed`: the account was closed for good, at the provider.
 * - `refused`: the provider refuses Restro's access and no removal came; `restro_key`: it refuses
 *   Restro's own key; `paused`: it does not answer.
 */
export type PayingProblem = 'paused' | 'lost' | 'restricted' | 'refused' | 'closed' | 'restro_key'

/** The problem with this connection, or null while card payments flow (or were never offered). */
export async function payingProblemAt(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
  connection: Pick<PayingConnection, 'state' | 'checks'>,
): Promise<PayingProblem | null> {
  if (connection.state === 'lost_access') {
    const reason = connection.checks.lostReason
    if (reason === 'account_closed') return 'closed'
    return reason === 'account_restricted' ? 'restricted' : 'lost'
  }
  if (connection.state !== 'connected') return null
  const [account] = await tx
    .select({ pausedAt: paymentAccounts.payingPausedAt, breaker: paymentAccounts.breaker })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  if (account === undefined || account.pausedAt === null) return null
  const cause = accessPauseCause(account.breaker)
  if (cause === 'access_refused') return 'refused'
  return cause === 'restro_key' ? 'restro_key' : 'paused'
}
