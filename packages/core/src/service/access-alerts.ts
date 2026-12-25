// Two alerts to Restro's team about a refused access that pauses nothing (#1290, D214): one call
// refused again and again while the key and the account answer, and the key Restro refunds with.
// The worker decides when each opens and closes (`apps/worker/src/payments/refused-calls.ts`,
// `refund-key.ts`); these commands keep each to one, and record it. Neither carries an amount.

import { alerts } from '@restro/db'
import { and, eq, isNull, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { RefusalRequestIdSchema } from '../provider-request-id'
import { RefusalCodeSchema } from './access-facts'
import { PAYMENT_CALL_REFUSED_KIND, PAYMENT_REFUND_KEY_REFUSED_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted } from './results'

const ProviderKind = z.string().min(1).max(32)
const RequestId = RefusalRequestIdSchema.nullable()

/** The alerts of one kind at the venue that `where` names, locked. */
async function lockAlerts(stx: ServiceTx, kind: string, where: SQL | undefined) {
  stx.rows.claim('alert', [`${kind}:${stx.venueId}`])
  return stx.tx
    .select({ id: alerts.id, doneAt: alerts.doneAt })
    .from(alerts)
    .where(and(eq(alerts.kind, kind), eq(alerts.subjectId, stx.venueId), where))
    .orderBy(alerts.id)
    .for('update')
}

async function raise(
  stx: ServiceTx,
  kind: string,
  details: Record<string, string | null>,
): Promise<void> {
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'restro',
    subjectId: stx.venueId,
    permission: null,
    details,
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({ kind: 'alert.raised', reason: kind, details: { alertId: id, ...details } })
}

/** Closes one alert; closed quietly, nobody is told (`quietReceivers`). */
async function close(stx: ServiceTx, kind: string, id: string, quietly: boolean): Promise<void> {
  await stx.tx
    .update(alerts)
    .set({
      doneAt: sql`now()`,
      doneBy: stx.provenance.actor,
      via: stx.via,
      nextRepeatAt: null,
      ...(quietly ? { details: sql`${alerts.details} || '{"closedQuietly": true}'::jsonb` } : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(alerts.id, id))
  await stx.log({ kind: 'alert.done', reason: kind, details: { alertId: id, resolved: true } })
}

/**
 * `paying.call_refused`: the provider refused one kind of call three times running at an account
 * that is otherwise reached, or took it again. Restro's team is told once per venue and call while
 * the alert is open, and not again on the service day a person marked it done; one that closed
 * because the call worked again leaves room for the next. It closes with no message: nothing was
 * paused.
 */
export function payingCallRefused() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('paying.call_refused'),
      action: z.enum(['raise', 'close']),
      providerKind: ProviderKind,
      /** The call in its general form, as the connector names it: no payment stands in it. */
      call: z.string().min(1).max(120),
      code: RefusalCodeSchema,
      requestId: RequestId,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const { action, providerKind, call, code, requestId } = command
      const kind = PAYMENT_CALL_REFUSED_KIND
      const sameCall = sql`${alerts.details} ->> 'call' = ${call}`
      if (action === 'close') {
        const open = await lockAlerts(stx, kind, and(sameCall, isNull(alerts.doneAt)))
        for (const { id } of open) await close(stx, kind, id, true)
        return accepted(null, { details: { closed: open.length } })
      }
      const told = await lockAlerts(
        stx,
        kind,
        and(
          sameCall,
          or(
            isNull(alerts.doneAt),
            and(
              eq(alerts.serviceDate, stx.serviceDate),
              sql`coalesce(${alerts.details} ->> 'closedQuietly', 'false') <> 'true'`,
            ),
          ),
        ),
      )
      if (told.length > 0) return accepted(null, { details: { raised: false } })
      await raise(stx, kind, { providerKind, call, code, requestId })
      return accepted(null, { details: { raised: true } })
    },
  })
}

/**
 * `paying.refund_key`: the provider refuses the key Restro refunds with, or takes it again. The
 * worker raises it on the venue whose refund showed it and only while none is open for that
 * provider anywhere; it closes saying so, whatever state the venue's own account is in.
 */
export function payingRefundKey() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('paying.refund_key'),
      action: z.enum(['raise', 'close']),
      providerKind: ProviderKind,
      /** The request id of the reading that was refused, not of the refund. */
      requestId: RequestId,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const { action, providerKind, requestId } = command
      const kind = PAYMENT_REFUND_KEY_REFUSED_KIND
      const open = await lockAlerts(
        stx,
        kind,
        and(sql`${alerts.details} ->> 'providerKind' = ${providerKind}`, isNull(alerts.doneAt)),
      )
      if (action === 'close') {
        for (const { id } of open) await close(stx, kind, id, false)
        return accepted(null, { details: { closed: open.length } })
      }
      if (open.length > 0) return accepted(null, { details: { raised: false } })
      await raise(stx, kind, { providerKind, requestId })
      return accepted(null, { details: { raised: true } })
    },
  })
}
