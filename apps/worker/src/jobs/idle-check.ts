// The idle check of a quiet POS connection (D192, #925; amends D120's "no checks during the night").
//
//   connection-idle-check  check one POS instance: when core's `idleCheckStep` says one is due, ask
//                          the connector's read-only probe once (`probeOnce`: the instance's budget,
//                          the same probe a pause uses) and feed the answer to the instance's
//                          breaker as any POS call's answer; then queue the next check for its time
//   connection-idle-tick   every minute: queue a check for each instance that serves a venue with
//                          Ordering on, between its opening and closing or with a table staff
//                          opened by hand outside them, and is not paused, so a restarted worker
//                          checks again
//
// What it keeps to:
// - It decides nothing of its own. A good answer is a good call, a failed one a failed call, and a
//   refusal (a wrong login, training mode, the fiscal device out) the breaker's `refused` event,
//   recorded through the breaker registry as an order's calls are: the breaker's rules decide
//   (D120, D122 §6). One failed check never pauses; the next comes 15–20 s later, so the rule "no
//   success for 60 s, with at least 3 attempts" can.
// - It never delays an order (D192 point 3): with no room in the instance's per-second budget (as
//   a table read, `hasRoomForRead`) or no turn at it, the check never leaves, is dropped and
//   records nothing. While the connection is failing a dropped check keeps the 15–20 s pace. A
//   good check writes nothing to the database.
// - A pause or the breaker's own probes that began while the probe ran win: the answer is dropped,
//   asked in the same serialised step that would record it (`recordUnless`).
// - Never while the connection is paused or its breaker probes it itself (a pause, the watch after
//   a lift, the hold after a timed-out write), never outside the venue's service hours (unless a
//   table staff opened by hand outside them is open, #1346) or where Ordering is off, never on the
//   simulated POS in production. A connection whose connector cannot be set up is skipped with a
//   fixed code; the others are checked. It sends no alert of its own: a pause it leads to is
//   alerted as any pause.
// - One waiting and one running check per instance (pg-boss's `short` policy with the instance's
//   singleton key and group, as `connection-probe`), so a restart never doubles one.
// - Read-only on the POS (rule 7): the probe is the connector's read-only probe.
// When the next check is due lives in this process's memory (`IdleChecks`); a restarted worker
// plans the first one about a minute ahead.

import {
  type ConnectionIdleCheckJob,
  ConnectionIdleCheckJobSchema,
  hoursConfigured,
  JOB_NAMES,
  prepareJob,
  readModules,
  readOrderingSettings,
  type ServiceReader,
} from '@restro/core'
import {
  BREAKER_CAUSES,
  type BreakerEvent,
  type BreakerState,
  firstIdleCheckAt,
  type IdleCheckOutcome,
  idleCheckStep,
  inServiceHours,
  nextIdleCheckAt,
  nextProbeAt,
} from '@restro/core/service'
import {
  authOrganization,
  type DbPool,
  type Integration,
  integrations,
  pauses,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import type { Job } from 'pg-boss'

import { WAITED_FOR_BACKSTOP_SECONDS } from '../connection'
import { tillVenueLinks } from '../connectors'
import {
  assertSimAllowed,
  ServiceConnectorRefused,
  serviceConnectorFor,
} from '../service-connectors'
import { type BreakerEnvironment, type ConnectionRef, SHARED_BREAKERS } from './breaker'
import { type ConnectionJobDeps, type ProbeVerdict, probeOnce } from './connection'
import { connectionPaused, SHARED_BUDGETS } from './floor'
import { venuesWithHandOpenedTable } from './service-hours'
import { defineJob, defineQueue, type JobDefinition, type WorkerContext } from './types'

/** When this process checks each connection next, and when it last checked it. */
interface IdleMemory {
  dueAt: number | null
  lastCheckAt: number | null
}

/** The idle checks' schedule in this process, one entry per instance. */
export class IdleChecks {
  readonly #memory = new Map<string, IdleMemory>()

  #of(ref: ConnectionRef): IdleMemory {
    const key = `${ref.tenantId}:${ref.integrationId}`
    let memory = this.#memory.get(key)
    if (memory === undefined) {
      memory = { dueAt: null, lastCheckAt: null }
      this.#memory.set(key, memory)
    }
    return memory
  }

  /** When the next check is due, and when the last one was answered (null: none yet). */
  read(ref: ConnectionRef): Readonly<IdleMemory> {
    return { ...this.#of(ref) }
  }

  /** The next check is due at `at`; null forgets it (the next sighting plans a fresh one). */
  due(ref: ConnectionRef, at: number | null): void {
    this.#of(ref).dueAt = at
  }

  /** A check was answered at `at`. */
  checked(ref: ConnectionRef, at: number): void {
    this.#of(ref).lastCheckAt = at
  }
}

/** The schedule every job of this process shares. */
export const SHARED_IDLE_CHECKS = new IdleChecks()

export interface IdleCheckDeps extends ConnectionJobDeps {
  readonly idle?: IdleChecks | undefined
  /** The random source of the gaps, in [0, 1); tests pass a fixed one. */
  readonly random?: (() => number) | undefined
}

/** One live venue a POS instance serves, with what the idle check needs of it. */
interface ServedVenue {
  readonly venueId: string
  readonly integrationId: string
  readonly integration: Pick<Integration, 'kind' | 'host' | 'config'>
  readonly ordering: boolean
  readonly inService: boolean
}

/** The live venues each live POS instance of one organisation serves, at `now`. */
async function servedVenues(
  pool: DbPool,
  tenantId: string,
  now: Date,
  integrationId?: string,
): Promise<ServedVenue[]> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({
        integrationId: integrations.id,
        venueId: venues.id,
        kind: integrations.kind,
        host: integrations.host,
        config: integrations.config,
        timeZone: venues.timezone,
        dayEndsAt: venues.serviceDayEndsAt,
        stored: venues.settings,
      })
      .from(integrations)
      .innerJoin(tillVenueLinks, eq(tillVenueLinks.integrationId, integrations.id))
      .innerJoin(venues, eq(venues.id, tillVenueLinks.venueId))
      .where(
        and(
          isNull(integrations.removedAt),
          isNull(venues.archivedAt),
          integrationId === undefined ? undefined : eq(integrations.id, integrationId),
        ),
      ),
  )
  const served = rows.map((row) => {
    const hours = readOrderingSettings(row.stored).serviceHours
    // A venue that has opened no weekday has no hours, so no service hours to check in.
    const inService =
      hoursConfigured(hours) &&
      inServiceHours(now, { timeZone: row.timeZone, dayEndsAt: row.dayEndsAt, hours })
    return {
      venueId: row.venueId,
      integrationId: row.integrationId,
      integration: { kind: row.kind, host: row.host, config: row.config },
      ordering: readModules(row.stored).ordering,
      inService,
    }
  })
  // The tables are read only when the hours alone leave a venue with Ordering on out of service.
  if (served.every((venue) => !venue.ordering || venue.inService)) return served
  const handOpened = await venuesWithHandOpenedTable(pool, tenantId, now)
  return served.map((venue) => ({
    ...venue,
    inService: venue.inService || handOpened.has(venue.venueId),
  }))
}

/** True when a venue the instance serves takes orders through it now (Ordering on, in service). */
const inServiceAt = (served: readonly ServedVenue[]) =>
  served.some((venue) => venue.ordering && venue.inService)

/** True when a venue the instance serves has Ordering on, in hours or not. */
const orderingAt = (served: readonly ServedVenue[]) => served.some((venue) => venue.ordering)

/** True while the breaker is open or probes the connection itself (the watch, a hold). */
const breakerProbes = (state: BreakerState) => state.open !== null || nextProbeAt(state) !== null

/** What one idle check run did: fixed codes only. */
export type IdleCheckRun =
  /** No connector to check: the instance is gone, or none can be built (the simulated POS in production). */
  | { readonly kind: 'skipped'; readonly reason: string }
  /** Nothing until the tick finds the connection quiet and in service again. */
  | { readonly kind: 'stopped'; readonly reason: 'ordering_off' | 'outside_hours' | 'probing' }
  /** Not yet: the next look is queued for its time. */
  | { readonly kind: 'waiting'; readonly reason: 'not_due' | 'recent_call'; readonly at: number }
  /** The probe left; `dropped` when a pause began meanwhile and its answer was not recorded. */
  | { readonly kind: 'checked'; readonly outcome: IdleCheckOutcome | 'dropped' }

/** Why a connector could not be set up other than a refusal (a missing scenario file, say). */
const SETUP_FAILED = 'connector_setup_failed'

/**
 * The connector of an instance, or why there is none to check: a refusal's code, or
 * `connector_setup_failed` for any other error (its text is never kept: it may carry a host).
 */
function buildConnector(
  integration: ServedVenue['integration'],
  deps: Pick<IdleCheckDeps, 'sim' | 'connectorFor'>,
): { connector: ServiceReader } | { reason: string } {
  try {
    // The simulated POS in production: refused before anything is built or asked.
    if (integration.kind === 'sim') assertSimAllowed(deps.sim)
    return { connector: (deps.connectorFor ?? serviceConnectorFor)(integration, deps.sim) }
  } catch (error) {
    if (error instanceof ServiceConnectorRefused) return { reason: error.code }
    return { reason: SETUP_FAILED }
  }
}

/** The connector of a live instance, or why there is none to check. */
async function connectorOf(
  pool: DbPool,
  ref: ConnectionRef,
  deps: IdleCheckDeps,
): Promise<{ connector: ServiceReader } | { reason: string }> {
  const [integration] = await withTenant(pool, ref.tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.id, ref.integrationId)),
  )
  if (integration === undefined || integration.removedAt !== null) {
    return { reason: 'no_such_instance' }
  }
  return buildConnector(integration, deps)
}

/** A probe's answer as the breaker takes any POS call's answer (D192 point 4). */
function callEventOf(verdict: ProbeVerdict): BreakerEvent {
  const ms = verdict.ms === undefined ? {} : { ms: verdict.ms }
  const failure = verdict.failure === undefined ? {} : { failure: verdict.failure }
  if (verdict.outcome === 'good') {
    return {
      kind: 'call',
      ok: true,
      ...(verdict.ms === undefined ? {} : { elapsedMs: verdict.ms }),
    }
  }
  if (verdict.outcome === 'refused') {
    return {
      kind: 'refused',
      cause: verdict.cause ?? BREAKER_CAUSES.unreachable,
      source: 'probe',
      ...ms,
      ...failure,
    }
  }
  return {
    kind: 'call',
    ok: false,
    ...(verdict.ms === undefined ? {} : { elapsedMs: verdict.ms }),
    ...failure,
  }
}

/** Runs a `connection-idle-check` job: checks the connection when a check is due. */
export async function runIdleCheck(
  env: BreakerEnvironment,
  payload: ConnectionIdleCheckJob,
  deps: IdleCheckDeps,
): Promise<IdleCheckRun> {
  const ref = { tenantId: payload.tenantId, integrationId: payload.integrationId }
  const idle = deps.idle ?? SHARED_IDLE_CHECKS
  const random = deps.random ?? Math.random
  const breakers = deps.breakers ?? SHARED_BREAKERS

  const found = await connectorOf(env.pool, ref, deps)
  if ('reason' in found) {
    idle.due(ref, null)
    return { kind: 'skipped', reason: found.reason }
  }

  /** The connection is paused, or its breaker probes it itself, with the breaker's state. */
  const probingWith = async (state: BreakerState) =>
    breakerProbes(state) || (await connectionPaused(env.pool, ref.tenantId, ref.integrationId))
  const now = env.now()
  const served = await servedVenues(env.pool, ref.tenantId, now, ref.integrationId)
  if (!orderingAt(served)) {
    idle.due(ref, null)
    return { kind: 'stopped', reason: 'ordering_off' }
  }
  const memory = idle.read(ref)
  const step = idleCheckStep(
    {
      now: now.getTime(),
      inService: inServiceAt(served),
      probing: await probingWith(await breakers.state(env, ref)),
      lastGoodAt: breakers.lastGoodAt(ref),
      lastCheckAt: memory.lastCheckAt,
      dueAt: memory.dueAt,
    },
    random,
  )
  if (step.kind === 'stop') {
    idle.due(ref, null)
    return { kind: 'stopped', reason: step.reason }
  }
  if (step.kind === 'wait') {
    idle.due(ref, step.at)
    await queueIdleCheck(env, ref, step.at)
    return { kind: 'waiting', reason: step.reason, at: step.at }
  }

  // Never in an order's way: with no room in the instance's per-second budget the check does not
  // leave, as a table read (`readings.ts`); with no turn at the budget it never left either.
  const budgets = deps.budgets ?? SHARED_BUDGETS
  const verdict = budgets.hasRoomForRead(ref.integrationId, found.connector)
    ? await probeOnce(env, ref, found.connector, deps)
    : 'no_turn'
  let outcome: IdleCheckOutcome | 'dropped'
  if (verdict === 'no_turn') {
    // It never left: dropped, nothing recorded.
    outcome = 'no_turn'
  } else {
    // A pause or the breaker's own probes that began while the probe ran decide from here: asked
    // in the step that would record the answer, so nothing can begin in between.
    const recorded = await breakers.recordUnless(env, ref, callEventOf(verdict), probingWith)
    outcome = recorded === null ? 'dropped' : verdict.outcome
  }
  const answeredAt = env.now().getTime()
  if (outcome !== 'no_turn') idle.checked(ref, answeredAt)
  if (outcome === 'dropped') {
    idle.due(ref, null)
    return { kind: 'checked', outcome }
  }
  // While the connection is failing, a dropped check keeps the 15–20 s pace.
  const failing = outcome === 'no_turn' && (await breakers.state(env, ref)).failingSince !== null
  const at = nextIdleCheckAt(outcome, answeredAt, random, failing)
  idle.due(ref, at)
  await queueIdleCheck(env, ref, at)
  return { kind: 'checked', outcome }
}

/** Queues the instance's next idle check to start at `at`; true when the queue took it. */
async function queueIdleCheck(
  env: Pick<BreakerEnvironment, 'queue' | 'now' | 'log'>,
  ref: ConnectionRef,
  at: number,
): Promise<boolean> {
  if (env.queue === undefined) return false
  try {
    const job = prepareJob(JOB_NAMES.connectionIdleCheck, ConnectionIdleCheckJobSchema.parse(ref))
    const id = await env.queue.send(JOB_NAMES.connectionIdleCheck, job.data, {
      singletonKey: job.singletonKey,
      ...(job.group === undefined ? {} : { group: job.group }),
      startAfter: Math.max(0, Math.ceil((at - env.now().getTime()) / 1000)),
    })
    return id !== null
  } catch {
    // The error may carry the queue's own text: the line keeps the instance only.
    env.log.warn({ integrationId: ref.integrationId }, 'an idle check could not be queued')
    return false
  }
}

/**
 * The instances to check now, in every organisation: live, serving a venue with Ordering on that
 * is between its opening and closing or has a table staff opened by hand outside them, not paused,
 * and with a connector to check (never the simulated POS in production).
 */
export async function idleCheckTargets(
  env: Pick<BreakerEnvironment, 'pool' | 'log'>,
  now: Date,
  deps: Pick<IdleCheckDeps, 'sim' | 'connectorFor'>,
): Promise<ConnectionRef[]> {
  const { pool } = env
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const found: ConnectionRef[] = []
  for (const organisation of organisations) {
    const served = await servedVenues(pool, organisation.id, now)
    const paused = new Set(
      (
        await withTenant(pool, organisation.id, (tx) =>
          tx
            .select({ integrationId: pauses.targetId })
            .from(pauses)
            .where(and(eq(pauses.scope, 'connection'), isNull(pauses.liftedAt))),
        )
      ).map((row) => row.integrationId),
    )
    const ids = [...new Set(served.map((venue) => venue.integrationId))].sort()
    for (const integrationId of ids) {
      const ofInstance = served.filter((venue) => venue.integrationId === integrationId)
      const first = ofInstance[0]
      if (first === undefined || !inServiceAt(ofInstance) || paused.has(integrationId)) continue
      // No connector to check (none wired for its kind, or the simulated POS in production): the
      // job would only skip it. One that fails to set up is logged with a fixed code; the rest go on.
      const built = buildConnector(first.integration, deps)
      if ('reason' in built) {
        if (built.reason === SETUP_FAILED) {
          env.log.warn({ integrationId, code: SETUP_FAILED }, 'an idle check target was skipped')
        }
        continue
      }
      found.push({ tenantId: organisation.id, integrationId })
    }
  }
  return found
}

/** One minute tick: queues each target's check for its time. Answers how many were queued. */
export async function queueIdleChecks(
  env: BreakerEnvironment,
  deps: IdleCheckDeps,
): Promise<{ targets: number; queued: number }> {
  const idle = deps.idle ?? SHARED_IDLE_CHECKS
  const random = deps.random ?? Math.random
  const now = env.now().getTime()
  const targets = await idleCheckTargets(env, env.now(), deps)
  let queued = 0
  for (const ref of targets) {
    let at = idle.read(ref).dueAt
    if (at === null) {
      at = firstIdleCheckAt(now, random)
      idle.due(ref, at)
    }
    if (await queueIdleCheck(env, ref, at)) queued += 1
  }
  return { targets: targets.length, queued }
}

export const connectionIdleCheckQueue = defineQueue({
  name: JOB_NAMES.connectionIdleCheck,
  options: {
    // One waiting and one running per instance, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts), as `connection-probe`.
    policy: 'short',
    queue: {
      // Never retried: each run queues the next, and the tick covers a lost one.
      retryLimit: 0,
      expireInSeconds: 60,
      retentionSeconds: 10 * 60,
      deleteAfterSeconds: 60 * 60,
    },
    work: {
      pollingIntervalSeconds: 2,
      // Every check starts later, which wakes no one. At 10 s or more, checks 20 s apart could miss
      // the breaker's rule of three failures within a minute, and a dead POS would never pause.
      notifyPollingIntervalSeconds: WAITED_FOR_BACKSTOP_SECONDS,
      // Two dead POSes at once never wait for each other's probe (3 s): each one's failures come at
      // most 28 s apart (a 20 s gap, the poll, its own probe), so three span at most 56 s of the
      // minute. That margin holds for two. From three on, a check can wait for a free fetcher, 3 s
      // for each two ahead of it: a dead POS may then pause a check later. Never two checks of one
      // connection at once: one job per key waits, and one runs per group.
      localConcurrency: 2,
      groupConcurrency: 1,
    },
  },
})

/** The idle check and the minute tick that queues it. */
export function createIdleCheckJobs(deps: IdleCheckDeps): JobDefinition[] {
  const idleCheck = defineJob<ConnectionIdleCheckJob>({
    ...connectionIdleCheckQueue,
    async handler(jobs: Job<ConnectionIdleCheckJob>[], context: WorkerContext) {
      for (const job of jobs) {
        const parsed = ConnectionIdleCheckJobSchema.safeParse(job.data)
        if (!parsed.success) {
          throw new Error(`the ${JOB_NAMES.connectionIdleCheck} job has an invalid payload`)
        }
        const run = await runIdleCheck(
          { pool: context.pool, log: context.log, now: context.now, queue: context.queue },
          parsed.data,
          deps,
        )
        // A good check or a wait is routine: it is logged at debug only.
        const routine = run.kind === 'waiting' || (run.kind === 'checked' && run.outcome === 'good')
        context.log[routine ? 'debug' : 'info'](
          { integrationId: parsed.data.integrationId, ...run },
          'connection idle check',
        )
      }
    },
  })

  const idleTick = defineJob({
    name: JOB_NAMES.connectionIdleTick,
    schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 0,
        expireInSeconds: 120,
        retentionSeconds: 10 * 60,
        deleteAfterSeconds: 60 * 60,
      },
    },
    async handler(_jobs, context) {
      const run = await queueIdleChecks(
        { pool: context.pool, log: context.log, now: context.now, queue: context.queue },
        deps,
      )
      context.log[run.queued > 0 ? 'info' : 'debug'](run, 'connection idle checks queued')
    },
  })

  return [idleCheck, idleTick] as JobDefinition[]
}
