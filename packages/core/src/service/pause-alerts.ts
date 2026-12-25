// The alerts a pause of paying leaves open, and the end of a pause that was about one account
// (#1290). Shared by the breaker's command (`paying-pause.ts`) and the account's own commands
// (`payment-connection.ts`), which end such a pause themselves.
//
// `access_refused` is a refusal of the venue's account: when that account is recorded as removed or
// closed, disconnected, or left behind for a new one, there is nothing left to wait for, so the
// pause ends with it. `restro_key` and an outage are about every account and stay.

import { alerts } from '@restro/db'
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import {
  PAYING_PAUSED_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_ACCOUNT_LOST_KIND,
  PAYMENT_KEY_REFUSED_KIND,
} from './alert-rules'
import type { ServiceTx } from './definition'

/** The two causes a proof finds (#1290): each lifts by the read that was refused. */
export const ACCESS_PAUSE_CAUSES = ['access_refused', 'restro_key'] as const
export type AccessPauseCause = (typeof ACCESS_PAUSE_CAUSES)[number]

/** The proof's cause of the pause a stored breaker holds, or null: an outage, or no pause. */
export function accessPauseCause(breaker: unknown): AccessPauseCause | null {
  const open = (breaker as { open?: { cause?: unknown } | null } | null)?.open
  return ACCESS_PAUSE_CAUSES.find((cause) => cause === open?.cause) ?? null
}

/** The alerts a pause may leave open, all closed when it ends. */
export const PAUSE_ALERTS = [
  PAYING_PAUSED_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_KEY_REFUSED_KIND,
] as const

export interface OpenAlert {
  readonly id: string
  readonly kind: string
  readonly serviceDate: string
}

/**
 * The venue's open alerts of a pause, and of the kinds in `also`, locked. They are claimed in one
 * call, before the account: alerts come before it everywhere (the lock order).
 */
export async function lockPauseAlerts(
  stx: ServiceTx,
  also: readonly string[] = [],
): Promise<OpenAlert[]> {
  const kinds = [...PAUSE_ALERTS, ...also]
  stx.rows.claim(
    'alert',
    kinds.map((kind) => `${kind}:${stx.venueId}`),
  )
  return stx.tx
    .select({ id: alerts.id, kind: alerts.kind, serviceDate: alerts.serviceDate })
    .from(alerts)
    .where(
      and(inArray(alerts.kind, kinds), eq(alerts.subjectId, stx.venueId), isNull(alerts.doneAt)),
    )
    .orderBy(alerts.id)
    .for('update')
}

/**
 * Closes the pause's alerts among `open`. One closed quietly sends nothing (`quietReceivers`):
 * its message would say that card payments are back.
 */
export async function closePauseAlerts(
  stx: ServiceTx,
  open: readonly OpenAlert[],
  quiet: (kind: string) => boolean,
): Promise<void> {
  for (const alert of open) {
    if (!PAUSE_ALERTS.some((kind) => kind === alert.kind)) continue
    await stx.tx
      .update(alerts)
      .set({
        doneAt: sql`now()`,
        doneBy: stx.provenance.actor,
        via: stx.via,
        nextRepeatAt: null,
        ...(quiet(alert.kind)
          ? { details: sql`${alerts.details} || '{"closedQuietly": true}'::jsonb` }
          : {}),
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(alerts.id, alert.id))
    await stx.log({
      kind: 'alert.done',
      reason: alert.kind,
      details: { alertId: alert.id, lifted: true },
    })
  }
}

/**
 * What the alert of a lost account carries when the account came back under a pause: it closed with
 * no message, because paying was not back yet, and the lift says it (`tellLostAccountBack`).
 */
export const TOLD_AT_LIFT = { closedQuietly: true, toldAtLift: true } as const

/**
 * The pause lifted: the last alert of a lost account that closed under it says now that card
 * payments are back, when they are. True when it does. The caller has claimed that kind's alerts.
 */
export async function tellLostAccountBack(stx: ServiceTx, takesCards: boolean): Promise<boolean> {
  const kept = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, PAYMENT_ACCOUNT_LOST_KIND),
        eq(alerts.subjectId, stx.venueId),
        isNotNull(alerts.doneAt),
        sql`${alerts.details} ->> 'toldAtLift' = 'true'`,
      ),
    )
    .orderBy(desc(alerts.doneAt))
    .for('update')
  for (const [index, { id }] of kept.entries()) {
    const tells = takesCards && index === 0
    await stx.tx
      .update(alerts)
      .set({
        // Its message goes out as if it closed now: paying works again only from here.
        ...(tells
          ? {
              doneAt: sql`now()`,
              details: sql`${alerts.details} - 'toldAtLift'::text - 'closedQuietly'::text`,
            }
          : { details: sql`${alerts.details} - 'toldAtLift'::text` }),
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(alerts.id, id))
  }
  return takesCards && kept.length > 0
}

/**
 * Ends a pause for the refused account, when that is what stands, because the account itself is
 * over: its alerts close with no message, and the caller writes what this returns with its own
 * change of the account. Any other pause stays, and nothing is returned.
 */
export async function endRefusedPause(
  stx: ServiceTx,
  open: readonly OpenAlert[],
  account: { readonly payingPausedAt: Date | null; readonly breaker: unknown },
): Promise<{ payingPausedAt: null; breaker: null } | Record<string, never>> {
  if (account.payingPausedAt === null || accessPauseCause(account.breaker) !== 'access_refused') {
    return {}
  }
  await closePauseAlerts(stx, open, () => true)
  return { payingPausedAt: null, breaker: null }
}
