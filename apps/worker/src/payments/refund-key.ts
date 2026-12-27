// The key Restro refunds with, when the provider refuses it (#1290, D214). A refund's refusal says
// nothing about paying: it starts no proof and feeds no breaker, and the refund waits and is asked
// again each run as before. After a run in which one was refused, or while the alert is open, the
// key is judged once per provider:
//
// - a refund was accepted in the run: the key is taken, whatever another club's refund was
//   answered. The open alert closes, saying so, and nothing is read;
// - else the control read is made with that same key. Refused, and a refund was refused in the
//   run: Restro's team is told, once while it lasts, on the venue whose refund showed it;
// - good, or refused only for want of the right to make that read (a key that is no longer taken
//   does not get that far), and no refund waits because access was refused: the alert closes,
//   saying so. While one does it stays open, because the read doesn't show that the key may refund:
//   a refund refused in the run, one the run's time didn't reach, and one that rests between two
//   refusals and was not asked (`refundsWaitForAccess`). A refund that only waits raises nothing;
// - no answer: nothing. The refunds' own refusals stay in the log.

import { randomUUID } from 'node:crypto'

import type { PaymentProvider } from '@restro/core'
import {
  applyService,
  PAYMENT_REFUND_KEY_REFUSED_KIND,
  type PendingRefund,
  refundsWaitForAccess,
  type ServiceCommand,
} from '@restro/core/service'
import { alerts, authOrganization, type DbPool, venues, withSystem, withTenant } from '@restro/db'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'

import type { PayingRef } from '../jobs/payment-breaker'
import type { Logger } from '../logger'

/** What a run of the refund job learnt of the key, per provider kind. */
export class RefundKeyAnswers {
  readonly accepted = new Set<string>()
  /** The first refund refused for Restro's access, per provider kind. */
  readonly refused = new Map<string, PayingRef>()

  tookOne(row: PendingRefund): void {
    this.accepted.add(row.providerKind)
  }

  refusedOne(row: PendingRefund): void {
    if (this.refused.has(row.providerKind)) return
    this.refused.set(row.providerKind, { tenantId: row.tenantId, venueId: row.venueId })
  }
}

interface Env {
  readonly pool: DbPool
  readonly log: Logger
}

/** Opens or closes the alert about each provider's refund key, by what the run and a read say. */
export async function settleRefundKeys(
  env: Env,
  providers: ReadonlyMap<string, PaymentProvider>,
  answers: RefundKeyAnswers,
): Promise<void> {
  const open = await openAlerts(env.pool)
  for (const kind of new Set([...open.keys(), ...answers.refused.keys()])) {
    const provider = providers.get(kind)
    if (provider === undefined) continue
    const refusedAt = answers.refused.get(kind)
    const alerted = open.get(kind) ?? []
    let taken = answers.accepted.has(kind) && alerted.length > 0
    if (!taken) {
      const read = await provider.readRefundAccess()
      const known =
        read.answer === 'good' || (read.answer === 'refused' && read.why === 'permission')
      taken =
        known &&
        refusedAt === undefined &&
        alerted.length > 0 &&
        !(await refundsWaitForAccess(env.pool, kind))
      if (read.answer === 'refused' && read.why === 'access') {
        env.log.warn(
          { provider: kind, code: read.code, requestId: read.requestId },
          'the provider refuses the refund key',
        )
        if (alerted.length === 0 && refusedAt !== undefined) {
          await write(env, refusedAt, 'raise', kind, read.requestId)
        }
      }
    }
    if (taken) for (const ref of alerted) await write(env, ref, 'close', kind, null)
  }
}

async function write(
  env: Env,
  ref: PayingRef,
  action: 'raise' | 'close',
  providerKind: string,
  requestId: string | null,
): Promise<void> {
  const command: ServiceCommand = { type: 'paying.refund_key', action, providerKind, requestId }
  const { result } = await applyService(env.pool, command, {
    tenantId: ref.tenantId,
    venueId: ref.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `refund-key-${randomUUID()}`,
  })
  if (result.status === 'refused') {
    env.log.warn(
      {
        venueId: ref.venueId,
        provider: providerKind,
        command: command.type,
        action,
        code: result.code,
      },
      'what the refund key answered was not recorded',
    )
  }
}

/**
 * Where the alert is open, by provider kind, in any organisation. Not at a deleted venue: nobody reads
 * its alerts, no command changes them, and one left open there would keep a new alert for that
 * provider from being raised at a venue that is still open (#1290).
 */
async function openAlerts(pool: DbPool): Promise<Map<string, PayingRef[]>> {
  const organizations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization).orderBy(asc(authOrganization.id)),
  )
  const open = new Map<string, PayingRef[]>()
  for (const { id: tenantId } of organizations) {
    const rows = await withTenant(pool, tenantId, (tx) =>
      tx
        .select({
          venueId: alerts.venueId,
          kind: sql<string | null>`${alerts.details} ->> 'providerKind'`,
        })
        .from(alerts)
        .innerJoin(venues, eq(venues.id, alerts.venueId))
        .where(
          and(
            eq(alerts.kind, PAYMENT_REFUND_KEY_REFUSED_KIND),
            isNull(alerts.doneAt),
            isNull(venues.archivedAt),
          ),
        ),
    )
    for (const { venueId, kind } of rows) {
      if (kind !== null) open.set(kind, [...(open.get(kind) ?? []), { tenantId, venueId }])
    }
  }
  return open
}
