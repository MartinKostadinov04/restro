// The alerts a pause of paying leaves open, and the end of a pause that was about one account
// (#1290). Shared by the breaker's command (`paying-pause.ts`) and the account's own commands
// (`payment-connection.ts`), which end such a pause themselves.
//
// `access_refused` is a refusal of the venue's account: when that account is recorded as removed or
// closed, disconnected, or left behind for a new one, there is nothing left to wait for, so the
// pause ends with it. `restro_key` and an outage are about every account and stay.

import { alerts } from '@restro/db'
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import { RECEIVERS, type Receiver, readDelivery } from './alert-delivery'
import {
  PAYING_PAUSED_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_ACCOUNT_LOST_KIND,
  PAYMENT_KEY_REFUSED_KIND,
} from './alert-rules'
import type { ServiceTx } from './definition'
import { PAYING_STOPPED_DETAIL } from './log'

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

/**
 * What an entry of something that stops paying says where card payments were on until then (#1290):
 * connected, able to take cards, and not paused already.
 */
export function payingStopped(
  account: { readonly state: string; readonly payingPausedAt: Date | null },
  checks: { readonly cardPayments: boolean },
): { readonly [PAYING_STOPPED_DETAIL]?: true } {
  const on = account.state === 'connected' && account.payingPausedAt === null
  return on && checks.cardPayments ? { [PAYING_STOPPED_DETAIL]: true } : {}
}

export interface OpenAlert {
  readonly id: string
  readonly kind: string
  readonly serviceDate: string
  readonly details: Readonly<Record<string, unknown>>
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
    .select({
      id: alerts.id,
      kind: alerts.kind,
      serviceDate: alerts.serviceDate,
      details: alerts.details,
    })
    .from(alerts)
    .where(
      and(inArray(alerts.kind, kinds), eq(alerts.subjectId, stx.venueId), isNull(alerts.doneAt)),
    )
    .orderBy(alerts.id)
    .for('update')
}

/** Whom a closing alert says nothing to: some of its receivers, or everyone. */
type Unsaid = 'everyone' | readonly Receiver[]

/**
 * Closes the pause's alerts among `open`. Whoever `unsaid` names is sent nothing
 * (`quietReceivers`): the message would say that card payments are back.
 */
async function closePauseAlerts(
  stx: ServiceTx,
  open: readonly OpenAlert[],
  unsaid: (alert: OpenAlert) => Unsaid,
): Promise<void> {
  for (const alert of open) {
    if (!PAUSE_ALERTS.some((kind) => kind === alert.kind)) continue
    const quiet = unsaid(alert)
    const mark = quiet === 'everyone' ? { closedQuietly: true } : { quietFor: quiet }
    await stx.tx
      .update(alerts)
      .set({
        doneAt: sql`now()`,
        doneBy: stx.provenance.actor,
        via: stx.via,
        nextRepeatAt: null,
        ...(quiet.length > 0
          ? { details: sql`${alerts.details} || ${JSON.stringify(mark)}::jsonb` }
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
 * no message, because paying was not back yet, and the lift says it (`closeAtLift`).
 */
export const TOLD_AT_LIFT = { closedQuietly: true, toldAtLift: true } as const

/** The venue's closed alerts of a lost account that wait for the lift, the last closed first. */
const waitingForLift = (stx: ServiceTx) =>
  and(
    eq(alerts.kind, PAYMENT_ACCOUNT_LOST_KIND),
    eq(alerts.subjectId, stx.venueId),
    isNotNull(alerts.doneAt),
    sql`${alerts.details} ->> 'toldAtLift' = 'true'`,
  )

/** The order in which the alerts of a lifted pause speak: a refused account before an outage. */
const SPEAKS_AT_LIFT = [
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYING_PAUSED_KIND,
] as const

/**
 * The pause lifted: closes its alerts, so that whoever was told that card payments stopped hears
 * once that they are back, where they are (`takesCards`). An alert speaks only to those it reached
 * (its delivery), so each receiver hears it from the first alert that did: the one of a lost
 * account that came back under the pause, else the pause's own. The alert about Restro's key
 * always speaks: it says that the key is taken again, which is true whatever this venue's account
 * does. The caller has claimed the lost account's alerts too (`lockPauseAlerts`).
 */
export async function closeAtLift(
  stx: ServiceTx,
  open: readonly OpenAlert[],
  takesCards: boolean,
): Promise<void> {
  const heard = new Set<Receiver>()
  /** Those the alert reached who hear it from another one; the rest hear it from this one. */
  const alreadyHeard = (details: OpenAlert['details']) => {
    const delivery = readDelivery(details)
    const reached = RECEIVERS.filter((receiver) => delivery[receiver] !== undefined)
    const quiet = reached.filter((receiver) => heard.has(receiver))
    for (const receiver of reached) heard.add(receiver)
    return { quiet, speaks: quiet.length < reached.length }
  }

  const lost = await stx.tx
    .select({ id: alerts.id, details: alerts.details })
    .from(alerts)
    .where(waitingForLift(stx))
    .orderBy(desc(alerts.doneAt))
    .for('update')
  for (const { id, details } of lost) {
    const { quiet, speaks } = takesCards ? alreadyHeard(details) : { quiet: [], speaks: false }
    const { toldAtLift: _, closedQuietly, ...rest } = details
    await stx.tx
      .update(alerts)
      .set({
        // Its message goes out as if it closed now: paying works again only from here.
        ...(speaks ? { doneAt: sql`now()` } : {}),
        details: speaks ? { ...rest, quietFor: quiet } : { ...rest, closedQuietly },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(alerts.id, id))
  }

  const quietAt = new Map<string, readonly Receiver[]>()
  for (const kind of SPEAKS_AT_LIFT) {
    for (const alert of open) {
      if (alert.kind === kind) quietAt.set(alert.id, alreadyHeard(alert.details).quiet)
    }
  }
  await closePauseAlerts(stx, open, (alert) => {
    if (alert.kind === PAYMENT_KEY_REFUSED_KIND) return []
    return takesCards ? (quietAt.get(alert.id) ?? []) : 'everyone'
  })
}

/**
 * Ends a pause for the refused account, when that is what stands, because the account itself is
 * over: its alerts close with no message, and the caller writes what this returns with its own
 * change of the account. An alert of a lost account that waited for this pause's lift waits no
 * more: a later pause's lift is not its own. Any other pause stays, and nothing is returned. The
 * caller has claimed the lost account's alerts too (`lockPauseAlerts`).
 */
export async function endRefusedPause(
  stx: ServiceTx,
  open: readonly OpenAlert[],
  account: { readonly payingPausedAt: Date | null; readonly breaker: unknown },
): Promise<{ payingPausedAt: null; payingPausedSeq: null; breaker: null } | Record<string, never>> {
  if (account.payingPausedAt === null || accessPauseCause(account.breaker) !== 'access_refused') {
    return {}
  }
  await closePauseAlerts(stx, open, () => 'everyone')
  await stx.tx
    .update(alerts)
    .set({
      details: sql`${alerts.details} - 'toldAtLift'::text`,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(waitingForLift(stx))
  return { payingPausedAt: null, payingPausedSeq: null, breaker: null }
}
