// The open alerts of a payment, read and closed by the command that settles what they ask. The caller
// holds their locks (`lockRoute`, `lockRefundRoute`).

import { alerts } from '@restro/db'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'

import type { ServiceTx } from './definition'

/** Closes the open alerts of a payment of these ids, as an answer would (no Done button). */
export async function closeAlertRows(
  stx: ServiceTx,
  rows: readonly { readonly id: string }[],
): Promise<void> {
  if (rows.length === 0) return
  await stx.tx
    .update(alerts)
    .set({
      doneAt: sql`now()`,
      doneBy: stx.provenance.actor,
      via: stx.via,
      nextRepeatAt: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        inArray(
          alerts.id,
          rows.map((row) => row.id),
        ),
        isNull(alerts.doneAt),
      ),
    )
}

/**
 * Brings back the closed alerts of a kind about a payment that carry this mark in their details, with
 * the details they had. The details also say who is told nothing more; no reminder is set.
 */
export async function reopenAlertRows(
  stx: ServiceTx,
  paymentId: string,
  kind: string,
  mark: string,
): Promise<void> {
  await stx.tx
    .update(alerts)
    .set({
      doneAt: null,
      doneBy: null,
      via: null,
      nextRepeatAt: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, kind),
        eq(alerts.subjectId, paymentId),
        isNotNull(alerts.doneAt),
        sql`${alerts.details} ->> ${mark}::text = 'true'`,
      ),
    )
}

/** The open alerts of a kind about a payment, optionally of one refund. Locked by `lockRoute`. */
export async function openAlertsOf(
  stx: ServiceTx,
  paymentId: string,
  kind: string,
  refund?: string,
): Promise<readonly { readonly id: string }[]> {
  return stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, kind),
        eq(alerts.subjectId, paymentId),
        isNull(alerts.doneAt),
        refund === undefined ? undefined : sql`${alerts.details} ->> 'refundId' = ${refund}`,
      ),
    )
}
