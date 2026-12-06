// The owner's notifications from a floor reading (#960): how many new tables the POS listed (D194
// §3: each starts Not assigned with the New badge and waits for its tag), and how many tables the
// reading found gone (D195 §2: one grouped notification per reading that made tables gone, whose
// action is Remove now). Counts and the instance only, never a table: the words name none.
//
// The worker sends them after the reading's transaction. One alert per kind per job, so a retried
// run adds none. They go to the people who may tag tables (`settings.payment_tables`).

import { alerts } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { FLOOR_TABLES_GONE_KIND, FLOOR_TABLES_NEW_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, type ServiceResult } from './results'

const schemaOf = <T extends string>(type: T) =>
  z.strictObject({
    type: z.literal(type),
    /** How many tables: at least one. */
    count: z.int().min(1).max(100_000),
    /** The instance the floor came from (its kind names `{source}`). */
    integrationId: z.string().regex(/^in_[0-9A-Za-z]+$/),
  })

async function raise(
  stx: ServiceTx,
  kind: string,
  command: { readonly count: number; readonly integrationId: string },
): Promise<ServiceResult> {
  stx.rows.claim('alert', [`${kind}:${stx.venueId}`])
  const [sameJob] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, kind),
        eq(alerts.subjectId, stx.venueId),
        eq(alerts.jobId, stx.provenance.jobId),
      ),
    )
    .limit(1)
  if (sameJob !== undefined) return accepted(null, { details: { raised: 0 } })
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId: stx.venueId,
    permission: 'settings.payment_tables',
    details: { count: command.count, integrationId: command.integrationId },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: kind,
    details: { alertId: id, count: command.count },
  })
  return accepted(null, { details: { raised: 1 } })
}

/** `floor.tables_new`: a reading listed new tables (or tables back after an archive). */
export const floorTablesNew = () =>
  defineCommand({
    schema: schemaOf('floor.tables_new'),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: (stx, command) => raise(stx, FLOOR_TABLES_NEW_KIND, command),
  })

/** `floor.tables_gone`: a reading made tables gone (D195 §2). */
export const floorTablesGone = () =>
  defineCommand({
    schema: schemaOf('floor.tables_gone'),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: (stx, command) => raise(stx, FLOOR_TABLES_GONE_KIND, command),
  })
