// One browser's alerts as people sign in and out on it (#1280). A browser has one subscription for the
// staff pages, and the worker sends to the account that switched it on, signed in or not: whoever has
// the phone next would be shown somebody else's alerts.
import { newId } from '@restro/core'
import { applyOrganization, endpointHashOf } from '@restro/core/service'
import { pushSubscriptions, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

import { getPool } from '../db'
import { logError, logWarn } from '../log'

/** An account, and every organisation its alerts may be kept in. */
export interface AlertsOwner {
  readonly userId: string
  readonly organizations: readonly string[]
}

/** The organisations where this browser's alerts are on for the account. */
async function onFor({ userId, organizations }: AlertsOwner, alerts: string): Promise<string[]> {
  const found: string[] = []
  for (const tenantId of organizations) {
    const rows = await withTenant(getPool(), tenantId, (tx) =>
      tx
        .select({ userId: pushSubscriptions.userId })
        .from(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.userId, userId),
            eq(pushSubscriptions.endpointHash, endpointHashOf(alerts)),
            isNull(pushSubscriptions.revokedAt),
          ),
        )
        .limit(1),
    )
    if (rows.length > 0) found.push(tenantId)
  }
  return found
}

/** Whether this browser's alerts are the account's own. */
export const alertsAreTheirs = async (owner: AlertsOwner, alerts: string): Promise<boolean> =>
  (await onFor(owner, alerts)).length > 0

/**
 * Ends the account's alerts on this browser. Never throws: they end as the person goes, and nobody is
 * kept in or out over them; the browser ends its own half by itself (`push-device.ts`).
 */
export async function endAlertsHere(owner: AlertsOwner, alerts: string): Promise<void> {
  try {
    for (const tenantId of await onFor(owner, alerts)) {
      const ended = await applyOrganization(
        getPool(),
        { type: 'push.end', userId: owner.userId, endpointHash: endpointHashOf(alerts) },
        { tenantId, origin: 'worker', actor: { kind: 'system' }, jobId: newId('jb') },
      )
      if (ended.status === 'refused') logWarn('alerts_here_not_ended', { code: ended.code })
    }
  } catch (error) {
    logError('alerts_here_not_ended', error)
  }
}
