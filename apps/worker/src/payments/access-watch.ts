// The slow watch (#1290, D214): a venue nobody pays at would learn only from a guest that Restro's
// access is gone. Once a day it asks at each connected account that no payment reached for a day.
//
// - It runs in the recovery pass (`../jobs/payment-recovery.ts`), which already goes through every
//   organisation's accounts and holds the breakers the proof needs. The job that reads the
//   providers' notices knows only the accounts a message came for.
// - Both reads are made: the one as the account, which is what a payment needs, and the account's
//   own record, the only place that says `closed`. The record alone still answers after access is
//   taken away, so it would not do.
// - It decides nothing: a refusal or a closed account goes to the proof (`./access-proof.ts`). No
//   answer concludes nothing, and the account waits for its next day like any other.
// - It looks while a pause stands too: the pause's own probes never learn that an account closed.
// - Once a day is kept by a stamp in the database, written before the reads (`accessCheckedAt`). A
//   worker that starts again finds it, and two workers never both read. `room` spreads the first
//   look at many venues over several passes.

import { randomUUID } from 'node:crypto'
import { type PaymentProvider, providerRef, readAccountChecks } from '@restro/core'
import { applyService } from '@restro/core/service'
import { type DbPool, paymentAccounts, paymentSteps, venues, withTenant } from '@restro/db'
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, max } from 'drizzle-orm'

import type { PaymentBreakers } from '../jobs/payment-breaker'
import type { Logger } from '../logger'
import type { AccessProofs } from './access-proof'

/** How long an account may go without an answer to a paying call, or a look, before it is read. */
export const WATCH_EVERY_MS = 24 * 60 * 60_000

/** The paying calls a good answer is recorded of; a refund says nothing about paying. */
const PAYING_STEPS = ['createHold', 'capture', 'release', 'findByPaymentId']

export interface WatchEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
}

export interface WatchDeps {
  readonly providers: ReadonlyMap<string, PaymentProvider>
  readonly breakers: PaymentBreakers
  readonly proofs: AccessProofs
}

interface QuietAccount {
  readonly venueId: string
  readonly accountRef: string
  readonly provider: PaymentProvider
  readonly previous: string | null
}

/** Looks at up to `room` quiet accounts of the organisation; returns how many it read. */
export async function watchAccounts(
  env: WatchEnvironment,
  deps: WatchDeps,
  tenantId: string,
  room: number,
): Promise<number> {
  if (room <= 0) return 0
  const now = env.now()
  const dayAgo = new Date(now.getTime() - WATCH_EVERY_MS)
  const looks: Promise<void>[] = []
  for (const account of await dueAccounts(env.pool, deps, tenantId, dayAgo)) {
    if (looks.length >= room) break
    try {
      const reached = await lastReached(env.pool, tenantId, account.venueId, dayAgo)
      const stamped = await stamp(env, tenantId, account, reached ?? now)
      if (stamped && reached === null) looks.push(look(env, deps, tenantId, account))
    } catch (error) {
      env.log.warn({ venueId: account.venueId, err: error }, 'the watch of a quiet account failed')
    }
  }
  await Promise.all(looks)
  return looks.length
}

/** The connected accounts not looked at, and not connected, within the day. */
async function dueAccounts(
  pool: DbPool,
  deps: WatchDeps,
  tenantId: string,
  dayAgo: Date,
): Promise<QuietAccount[]> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({
        venueId: paymentAccounts.venueId,
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        checks: paymentAccounts.checks,
      })
      .from(paymentAccounts)
      .innerJoin(venues, eq(venues.id, paymentAccounts.venueId))
      .where(
        and(
          eq(paymentAccounts.state, 'connected'),
          isNotNull(paymentAccounts.accountRef),
          lt(paymentAccounts.connectedAt, dayAgo),
          isNull(venues.archivedAt),
        ),
      )
      .orderBy(asc(paymentAccounts.venueId)),
  )
  return rows.flatMap(({ venueId, providerKind, accountRef, checks }) => {
    const provider = deps.providers.get(providerKind)
    const previous = readAccountChecks(checks).accessCheckedAt
    if (provider === undefined || accountRef === null) return []
    if (previous !== null && Date.parse(previous) > dayAgo.getTime()) return []
    return [{ venueId, accountRef, provider, previous }]
  })
}

/** When a paying call at the venue was last answered well, within the day. */
async function lastReached(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  dayAgo: Date,
): Promise<Date | null> {
  const [row] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ at: max(paymentSteps.at) })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.venueId, venueId),
          inArray(paymentSteps.step, PAYING_STEPS),
          eq(paymentSteps.outcome, 'done'),
          gt(paymentSteps.at, dayAgo),
        ),
      ),
  )
  return row?.at ?? null
}

/** True when this pass has the account's day to itself. */
async function stamp(
  env: WatchEnvironment,
  tenantId: string,
  { venueId, accountRef, previous }: QuietAccount,
  at: Date,
): Promise<boolean> {
  const { result } = await applyService(
    env.pool,
    { type: 'payment_account.watched', accountRef, previous, at: at.toISOString() },
    {
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `access-watch-${randomUUID()}`,
    },
  )
  return result.status === 'accepted' && result.details.changed === true
}

async function look(
  env: WatchEnvironment,
  deps: WatchDeps,
  tenantId: string,
  { venueId, accountRef, provider }: QuietAccount,
): Promise<void> {
  const account = providerRef(accountRef)
  const [acting, record] = await Promise.all([
    provider.readAccess(account).catch(() => null),
    provider.readConnection(account).catch(() => null),
  ])
  const closedSeen = record?.complete === true && record.value.closed === true
  const recordRefused = record?.complete === false && record.refusal?.scope === 'account'
  if (acting?.answer !== 'refused' && !recordRefused && !closedSeen) return
  const { breakers } = deps
  const ref = { tenantId, venueId }
  deps.proofs.start({ env, ref, provider, accountRef, breakers, urgent: true, closedSeen })
}
