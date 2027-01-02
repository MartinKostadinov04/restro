// One browser's alerts as people sign in and out on it (#1280). A browser has one subscription for the
// staff pages, and the worker sends to the account that switched it on, signed in or not: whoever has
// the phone next would be shown somebody else's alerts.
import { newId } from '@restro/core'
import { applyOrganization, endpointHashOf } from '@restro/core/service'
import { pushSubscriptions, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'

import { getPool } from '../db'
import { logError, logWarn } from '../log'

/** Where a browser's alerts are sent, as its page says it. */
export const Alerts = z.string().min(1).max(2048)

/** An account, and every organisation its alerts may be kept in. */
export interface AlertsOwner {
  readonly userId: string
  readonly organizations: readonly string[]
}

/** One browser the account's alerts are on for, in one organisation. */
interface AlertsOn {
  readonly tenantId: string
  readonly endpointHash: string
}

/** Every browser the account's alerts are on for. */
async function onFor({ userId, organizations }: AlertsOwner): Promise<AlertsOn[]> {
  const found: AlertsOn[] = []
  for (const tenantId of organizations) {
    const rows = await withTenant(getPool(), tenantId, (tx) =>
      tx
        .select({ endpointHash: pushSubscriptions.endpointHash })
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.userId, userId), isNull(pushSubscriptions.revokedAt))),
    )
    found.push(...rows.map(({ endpointHash }) => ({ tenantId, endpointHash })))
  }
  return found
}

/** Whether this browser's alerts are the account's own. */
export const alertsAreTheirs = async (owner: AlertsOwner, alerts: string): Promise<boolean> =>
  (await onFor(owner)).some(({ endpointHash }) => endpointHash === endpointHashOf(alerts))

/**
 * Ends the account's alerts on this browser; false when some may still come. Never throws: they end as
 * the person goes, and nobody is kept in or out over them; the browser ends its own half by itself
 * (`push-device.ts`).
 */
export const endAlertsHere = (owner: AlertsOwner, alerts: string): Promise<boolean> =>
  endWhere(owner, (endpointHash) => endpointHash === endpointHashOf(alerts))

/**
 * Ends the account's alerts on every browser but this one, and on this one too when `here` is null;
 * false when some may still come. For a passkey that may have been used on another browser: an alert
 * device's row doesn't say whose browser it is, so none is left that could be that one's. Where the person is still signed in, Tonight switches it
 * on again as it opens (`push-control.tsx`).
 */
export const endAlertsElsewhere = (owner: AlertsOwner, here: string | null): Promise<boolean> =>
  endWhere(owner, (endpointHash) => here === null || endpointHash !== endpointHashOf(here))

async function endWhere(
  owner: AlertsOwner,
  ends: (endpointHash: string) => boolean,
): Promise<boolean> {
  try {
    let all = true
    for (const { tenantId, endpointHash } of await onFor(owner)) {
      if (!ends(endpointHash)) continue
      const ended = await applyOrganization(
        getPool(),
        { type: 'push.end', userId: owner.userId, endpointHash },
        { tenantId, origin: 'worker', actor: { kind: 'system' }, jobId: newId('jb') },
      )
      if (ended.status === 'refused') {
        logWarn('alerts_here_not_ended', { code: ended.code })
        all = false
      }
    }
    return all
  } catch (error) {
    logError('alerts_here_not_ended', error)
    return false
  }
}
