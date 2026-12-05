// Venues on one POS that paused together (#920; D120's grouping). The minute `connection-tick`
// already reads every organisation as the system (`pausedConnections`); when two or more
// connections are paused, it asks here whether a group of one POS kind is due its alert.
//
// Where the alert lives: no new table, column or read. Each organisation is read through
// `withTenant`, as `pausedConnections` and the alert delivery do, for its active connection pauses
// and the grouped alerts it holds; the alert's row is written by `applyService` in the organisation
// and venue of the group's newest pause (`connections.paused_together`), and the delivery sends it
// to Restro's team chat like any team alert. The logs here carry fixed codes and counts only.

import { randomUUID } from 'node:crypto'
import {
  applyService,
  CONNECTIONS_PAUSED_TOGETHER_KIND,
  type DueGroup,
  diagnosisOf,
  type GroupedPause,
  groupReasonOf,
  groupsDue,
  PAUSE_GROUP,
  type PriorGroupAlert,
  pauseFailure,
  pauseReasonOf,
} from '@restro/core/service'
import {
  alerts,
  authOrganization,
  type DbPool,
  integrations,
  pauses,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, eq, gte, isNull } from 'drizzle-orm'

import type { Logger } from '../logger'

/** The error's class name only: a failure's own text may hold a venue's or a database's detail. */
const errorClassOf = (error: unknown) => (error instanceof Error ? error.name : 'unknown')

/** Reads every organisation's active connection pauses and the grouped alerts it holds. */
export async function readPauseGroups(
  pool: DbPool,
  now: number,
): Promise<{ pauses: GroupedPause[]; prior: PriorGroupAlert[] }> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const found: GroupedPause[] = []
  const prior: PriorGroupAlert[] = []
  // Alerts older than this can no longer belong to a group that is still announced.
  const since = new Date(now - PAUSE_GROUP.freshMs - PAUSE_GROUP.windowMs)
  for (const organisation of organisations) {
    const read = await withTenant(pool, organisation.id, async (tx) => ({
      paused: await tx
        .select({
          venueId: pauses.venueId,
          integrationId: pauses.targetId,
          startedAt: pauses.startedAt,
          cause: pauses.cause,
          details: pauses.details,
          posKind: integrations.kind,
        })
        .from(pauses)
        .innerJoin(integrations, eq(integrations.id, pauses.targetId))
        .where(
          and(
            eq(pauses.scope, 'connection'),
            eq(pauses.restroStarted, true),
            isNull(pauses.liftedAt),
          ),
        ),
      raised: await tx
        .select({ details: alerts.details, raisedAt: alerts.raisedAt })
        .from(alerts)
        .where(and(eq(alerts.kind, CONNECTIONS_PAUSED_TOGETHER_KIND), gte(alerts.raisedAt, since))),
    }))
    for (const row of read.paused) {
      const failure = pauseFailure(diagnosisOf(row.details), row.details.breaker)
      found.push({
        tenantId: organisation.id,
        venueId: row.venueId,
        integrationId: row.integrationId,
        posKind: row.posKind,
        startedAt: row.startedAt.getTime(),
        reason: pauseReasonOf(row.cause, failure?.class),
      })
    }
    for (const row of read.raised) {
      const { posKind, count } = row.details
      if (typeof posKind === 'string' && typeof count === 'number') {
        prior.push({ posKind, count, raisedAt: row.raisedAt.getTime() })
      }
    }
  }
  return { pauses: found, prior }
}

/** Raises the alert of a due group, in the organisation and venue of its newest pause. */
async function raise(pool: DbPool, group: DueGroup): Promise<'raised' | string> {
  const { anchor } = group
  const { result } = await applyService(
    pool,
    {
      type: 'connections.paused_together',
      integrationId: anchor.integrationId,
      posKind: group.posKind,
      count: group.count,
      reason: groupReasonOf(group.reason),
    },
    {
      tenantId: anchor.tenantId,
      venueId: anchor.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `paused-together-${randomUUID()}`,
    },
  )
  return result.status === 'refused' ? result.code : 'raised'
}

/**
 * Raises one alert for each group of one POS kind that is due it. Never throws: a failed read or
 * write is logged and the next tick tries again, so the probes the tick queued are never held up.
 * Answers how many alerts it raised.
 */
export async function raisePausedTogether(
  pool: DbPool,
  log: Pick<Logger, 'warn' | 'info'>,
  now: number,
): Promise<number> {
  let raised = 0
  try {
    const read = await readPauseGroups(pool, now)
    for (const group of groupsDue(read.pauses, read.prior, now)) {
      try {
        const outcome = await raise(pool, group)
        if (outcome === 'raised') {
          raised += 1
          log.info(
            { posKind: group.posKind, count: group.count, reason: group.reason },
            'venues paused together',
          )
        } else {
          log.warn({ posKind: group.posKind, code: outcome }, 'the grouped alert was refused')
        }
      } catch (error) {
        log.warn(
          { posKind: group.posKind, errorClass: errorClassOf(error) },
          'the grouped alert failed',
        )
      }
    }
  } catch (error) {
    log.warn({ errorClass: errorClassOf(error) }, 'the paused groups could not be read')
  }
  return raised
}
