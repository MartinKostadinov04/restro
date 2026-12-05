// `connections.paused_together` (#920): the worker found pauses on several connections of one POS
// kind that started within minutes of each other, and raises one alert to Restro's team. The worker
// decides when (`groupsDue`, `./pause-group.ts`: it reads every organisation as the system, which
// no one organisation's command can); this command only writes the row, in the organisation and
// venue of the group's newest pause, through the same path as every service write (D122 §9).
//
// The row's details hold the count, the POS kind, the window and the shared reason: no venue, no
// connection, no organisation beyond the row's own columns, which only Restro's team reads (the
// kind is a team alert, so the Log shows it to the team alone). One alert per job: a retried run
// adds none.

import { alerts } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { newId } from '../ids'
import { CONNECTIONS_PAUSED_TOGETHER_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { GROUP_REASONS, PAUSE_GROUP_WINDOW_MINUTES } from './pause-group'
import { accepted, type ServiceResult } from './results'

const schema = z.strictObject({
  type: z.literal('connections.paused_together'),
  /** The newest paused connection (`in_…`): the alert's subject, so its venue holds the row. */
  integrationId: z.string().regex(/^in_[0-9A-Za-z]+$/),
  /** The POS kind the pauses share (`integrations.kind`); the words name it by its label. */
  posKind: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  /** How many connections are paused together. */
  count: z.int().min(2).max(100_000),
  /** What most of the pauses share, or null for the neutral words. */
  reason: z.enum(GROUP_REASONS).nullable(),
})

/** Raises the grouped alert; a retried job adds none. */
export async function raisePausedTogether(
  stx: ServiceTx,
  command: z.infer<typeof schema>,
): Promise<ServiceResult> {
  stx.rows.claim('alert', [`${CONNECTIONS_PAUSED_TOGETHER_KIND}:${command.integrationId}`])
  const [sameJob] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.kind, CONNECTIONS_PAUSED_TOGETHER_KIND),
        eq(alerts.subjectId, command.integrationId),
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
    kind: CONNECTIONS_PAUSED_TOGETHER_KIND,
    audience: 'restro',
    subjectId: command.integrationId,
    permission: null,
    details: {
      posKind: command.posKind,
      count: command.count,
      minutes: PAUSE_GROUP_WINDOW_MINUTES,
      ...(command.reason === null ? {} : { reason: command.reason }),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reason: CONNECTIONS_PAUSED_TOGETHER_KIND,
    details: { alertId: id },
  })
  return accepted(null, { details: { raised: 1 } })
}

/** The command's definition: the worker's (its minute tick finds the group). */
export const connectionsPausedTogether = () =>
  defineCommand({
    schema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: raisePausedTogether,
  })
