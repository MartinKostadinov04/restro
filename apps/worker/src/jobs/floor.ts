// The floor reading jobs (#71; spec #64 Implementation Decisions 3 and 7; verification: platform
// rows 11 and 20, review-2 row 11).
//
//   floor-read       read one mapped venue's floor through its instance's service connector and
//                    write it (bars, tables, the payment tables among them) through `apply()`
//   floor-read-tick  every minute: queue a read for each mapped venue of a floor-reading kind whose
//                    last read is older than the interval
//
// What the job keeps to:
// - A reading that is not complete concludes nothing and writes nothing (rule 6): `applyFloor`
//   refuses it, and the run says so. A table that vanishes from a complete reading is gone (D195):
//   it pauses its open sitting through `applyService` (it is never deleted, never ended); one listed
//   again lifts the pause. Only the worker sends those commands.
// - The automatic archive of gone tables (D195 §4) runs here, after a complete reading, because
//   only a complete reading counts towards it: an outage with no complete reading archives nothing,
//   and no other schedule is needed. A table left out (open for phones, or a Payment table a
//   payment holds) is archived by the first complete reading after that ends. The code files of
//   the archived tables go through the token job.
// - The owner is told how many new tables and how many gone tables a reading found (#960): one
//   notification of each, counts only.
// - The instance, not the venue, owns the connection: two venues sharing one POS installation take
//   turns on one budget (a limiter per instance, shared by every job of this process), and a
//   connection pause is the instance's (`pauses` scope `connection`, target the `in_` id), which
//   stops both venues' reads at once. Each venue still reads only its own halls or bars
//   (`venues.settings.floor_source`).
// - A `sim` instance is refused in production before anything is recorded against its host.
// - The web app never calls a POS; this job is the only reader.

import {
  type AbsenceHeld,
  CAUTIOUS_CALLS_PER_SECOND,
  JOB_NAMES,
  MAX_RETIRED_TOKENS,
  prepareJob,
  type ServiceReader,
  type VenueSyncJob,
  VenueSyncJobSchema,
} from '@restro/core'
import { applyFloor, archivedCodeFiles, finishJobRun, startJobRun } from '@restro/core/apply'
import {
  applyService,
  BUDGET_WAIT_MS,
  type FailureFields,
  MAX_GONE_TABLES,
} from '@restro/core/service'
import { systemAuthority } from '@restro/core/system-authority'
import {
  authOrganization,
  type DbPool,
  integrations,
  jobRuns,
  pauses,
  type RunNoteCode,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Job } from 'pg-boss'

import type { SimPolicy } from '../config'
import { tillVenueLinks } from '../connectors'
import type { Logger } from '../logger'
import {
  assertSimAllowed,
  readsFloor,
  ServiceConnectorRefused,
  serviceConnectorFor,
  serviceContext,
} from '../service-connectors'
import type { Enqueue } from '../sync/context'
import { createLimiter, type Limiter } from '../sync/limiter'
import { type ConnectionBreakers, SHARED_BREAKERS } from './breaker'
import { CallPacer, type PacerClock } from './call-pacer'
import { failureOfError, readingFailure } from './connection-failure'
import { defineJob, defineQueue, type JobDefinition, type WorkerContext } from './types'

const MINUTE = 60_000

/** A venue's floor is read again when its last read is this old. */
export const FLOOR_READ_INTERVAL_MS = 5 * MINUTE

/** The `job_runs.kind` of a floor read. */
export const FLOOR_RUN_KIND = 'floor_read'

/**
 * What a floor run says, as fixed codes in `details.note_codes` that the run history words in the
 * reader's language (#942). The run never stores the worker's own text or an error's message:
 * those stay in the log. A held absence conclusion is said by `details.absence_held` instead.
 */
export const FLOOR_NOTE = {
  /** Not read: the instance's connection is paused. */
  paused: 'floor_paused',
  /** Not read: the till venue serves no venue of ours any more. */
  skipped: 'floor_skipped',
  /** Refused before the POS was asked (a test POS in production, a host that is not allowed). */
  refused: 'floor_refused',
  /** The POS did not give a whole floor: nothing was concluded (rule 6). */
  incomplete: 'floor_incomplete',
  /** The floor could not be read or written. */
  failed: 'floor_failed',
  /** `count` tables of the reading belong to another venue of the instance. */
  claimedElsewhere: 'floor_claimed_elsewhere',
  /** `count` bars have a key too long to keep: their tables have no bar. */
  barsUnkeyed: 'floor_bars_unkeyed',
} as const

/** The connector kinds whose floor this worker reads. */
const FLOOR_KINDS = ['sim'] as const

/**
 * One budget per POS instance, shared by every job of this process (verification, review-2 row 11):
 * two venues of one installation never read it at the same time. An instance is one login (rule 9),
 * so its budgets are the login's: one call chain at a time, one call at a time, and a number of
 * calls a second (`paceOf`), the connector's figure or the cautious default.
 */
export class InstanceBudgets {
  readonly #limiters = new Map<string, Limiter>()
  readonly #chains = new Map<string, Limiter>()
  readonly #pacers = new Map<string, CallPacer>()
  readonly #clock: PacerClock | undefined

  /** `clock`: what the per-second budget runs on; tests pass the simulated POS's. */
  constructor(options: { readonly clock?: PacerClock } = {}) {
    this.#clock = options.clock
  }

  #pacer(integrationId: string, perSecond: number): CallPacer {
    let pacer = this.#pacers.get(integrationId)
    if (pacer === undefined || pacer.perSecond !== perSecond) {
      pacer = new CallPacer(perSecond, this.#clock)
      this.#pacers.set(integrationId, pacer)
    }
    return pacer
  }

  /** The login's per-second budget, for the seam's context: every call on the wire takes a place. */
  paceOf(
    integrationId: string,
    connector: Pick<ServiceReader, 'callsPerSecond'>,
  ): (signal: AbortSignal) => Promise<boolean> {
    const perSecond = connector.callsPerSecond ?? CAUTIOUS_CALLS_PER_SECOND
    return (signal) => this.#pacer(integrationId, perSecond).take(signal)
  }

  /** True while a read may start: it never takes the room a sent order or a payment needs. */
  hasRoomForRead(integrationId: string, connector: Pick<ServiceReader, 'callsPerSecond'>): boolean {
    const perSecond = connector.callsPerSecond ?? CAUTIOUS_CALLS_PER_SECOND
    return this.#pacer(integrationId, perSecond).hasRoomForRead()
  }

  forInstance(integrationId: string): Limiter {
    let limiter = this.#limiters.get(integrationId)
    if (limiter === undefined) {
      limiter = createLimiter(1)
      this.#limiters.set(integrationId, limiter)
    }
    return limiter
  }

  /** One chain of POS calls at a time on an instance (`PosTurn`). */
  chainOf(integrationId: string): Limiter {
    let limiter = this.#chains.get(integrationId)
    if (limiter === undefined) {
      limiter = createLimiter(1)
      this.#chains.set(integrationId, limiter)
    }
    return limiter
  }
}

/**
 * A run's turn for a chain of POS calls that belong together (the reads before a sent order and the
 * sent order; a route step's reads and its write). The worker runs several tables at once, and each
 * call of `forInstance` is one at a time but counts several calls on the POS's side (a table read
 * is two, a sent order three). Chains of two tables that took turns call by call use up a POS's limit
 * per second where one table's chain does not: the sent order's own read is then answered "busy", the
 * sent order's outcome is unknown, and the table pauses. So one instance runs one chain at a time, as
 * it did with one run per queue, while a run that only waits (a read-back window) holds nothing.
 */
export class PosTurn {
  readonly #budgets: InstanceBudgets
  #release: (() => void) | null = null

  constructor(budgets: InstanceBudgets) {
    this.#budgets = budgets
  }

  /** True once this run holds the instance's turn; false when none came within the wait. */
  async take(integrationId: string, waitMs: number = BUDGET_WAIT_MS): Promise<boolean> {
    if (this.#release !== null) return true
    return new Promise<boolean>((resolve, reject) => {
      let gaveUp = false
      const timer = setTimeout(() => {
        gaveUp = true
        resolve(false)
      }, waitMs)
      this.#budgets
        .chainOf(integrationId)
        .run(async () => {
          if (gaveUp) return
          clearTimeout(timer)
          await new Promise<void>((released) => {
            this.#release = released
            resolve(true)
          })
        })
        .catch(reject)
    })
  }

  /** Gives the turn up; nothing when this run holds none. */
  release(): void {
    this.#release?.()
    this.#release = null
  }
}

export interface FloorEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  /**
   * Queues a job (pg-boss `send`): the token job that removes the code files of archived tables,
   * and the booking file's when a zone was archived or came back (D198). Left out (some tests),
   * the files wait for the next change.
   */
  readonly enqueue?: Enqueue
}

export interface FloorJobDeps {
  readonly sim: SimPolicy
  readonly budgets?: InstanceBudgets
  /** The connection breakers (#79): every read is a call on the connection. */
  readonly breakers?: ConnectionBreakers
  /** Builds the connector of an instance; tests pass their own. */
  readonly connectorFor?: typeof serviceConnectorFor
  /**
   * True where a receipt email sender is configured (RECEIPT_FROM_ADDRESS, #186). A connector
   * that returns the POS's receipt file (`electronicReceiptFile`) is recorded as offering the
   * guest's email only then: with no sender the file could not reach the guest.
   */
  readonly receiptSender?: boolean
}

/** What one floor read did. */
export type FloorOutcome =
  /** Not run: the instance or link is gone, or the instance's connection is paused. */
  | { readonly kind: 'skipped'; readonly reason: string }
  /** Refused before the POS was asked (a `sim` instance in production, a host that is not allowed). */
  | { readonly kind: 'refused'; readonly code: string; readonly reason: string }
  /** The POS did not give a whole floor: nothing was concluded or written (rule 6). */
  | { readonly kind: 'incomplete'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string }
  | {
      readonly kind: 'read'
      readonly counters: Readonly<Record<string, number>>
      readonly notes: readonly RunNoteCode[]
    }

/** An instance's active connection pause, if any (the instance owns it, not a venue). */
export async function connectionPaused(
  pool: DbPool,
  tenantId: string,
  integrationId: string,
): Promise<boolean> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ id: pauses.id })
      .from(pauses)
      .where(
        and(
          eq(pauses.scope, 'connection'),
          eq(pauses.targetId, integrationId),
          isNull(pauses.liftedAt),
        ),
      )
      .limit(1),
  )
  return rows.length > 0
}

/** Reads one venue's floor and writes it. Never throws for what a POS or a refusal causes. */
export async function readFloorOf(
  env: FloorEnvironment,
  payload: VenueSyncJob,
  deps: FloorJobDeps,
): Promise<FloorOutcome> {
  const { pool, log, now } = env
  const { tenantId, integrationId, venueId } = payload

  const [integration] = await withTenant(pool, tenantId, (tx) =>
    tx.select().from(integrations).where(eq(integrations.id, integrationId)),
  )
  if (integration === undefined || integration.removedAt !== null) {
    return { kind: 'skipped', reason: 'this tenant has no such instance' }
  }
  if (!readsFloor(integration.kind)) {
    return { kind: 'skipped', reason: `${integration.kind} has no floor reading` }
  }

  const [link] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ bid: tillVenueLinks.bid })
      .from(tillVenueLinks)
      .where(
        and(eq(tillVenueLinks.integrationId, integrationId), eq(tillVenueLinks.venueId, venueId)),
      ),
  )
  if (link === undefined) return { kind: 'skipped', reason: 'the venue serves no till venue' }

  const authority = systemAuthority({ tenantId, reason: 'floor' })
  const run = await startJobRun(pool, authority, { kind: FLOOR_RUN_KIND, integrationId, venueId })
  // The run stores codes, never text (#942): the history words them, the log keeps the reason.
  const finish = async (
    status: 'completed' | 'failed',
    outcome: FloorOutcome,
    counters: Record<string, number> = {},
    noteCodes: readonly RunNoteCode[] = [],
    absenceHeld?: AbsenceHeld,
  ) => {
    await finishJobRun(pool, authority, run.id, {
      status,
      counters,
      noteCodes,
      venueId,
      ...(absenceHeld !== undefined ? { absenceHeld } : {}),
    })
    return outcome
  }

  // A `sim` instance in production: refused before the host is asked (test-POS design §7 risk 3).
  let connector: ServiceReader
  try {
    if (integration.kind === 'sim') assertSimAllowed(deps.sim)
    connector = (deps.connectorFor ?? serviceConnectorFor)(integration, deps.sim)
  } catch (error) {
    if (error instanceof ServiceConnectorRefused) {
      log.warn({ integrationId, code: error.code }, 'the floor read was refused')
      return finish('failed', { kind: 'refused', code: error.code, reason: error.message }, {}, [
        { code: FLOOR_NOTE.refused },
      ])
    }
    throw error
  }

  // The instance's pause stops every venue of it at once; a paused connection is probed by its
  // breaker (D120), not by reads.
  if (await connectionPaused(pool, tenantId, integrationId)) {
    return finish('completed', { kind: 'skipped', reason: 'the connection is paused' }, {}, [
      { code: FLOOR_NOTE.paused },
    ])
  }

  const budgets = deps.budgets ?? SHARED_BUDGETS
  const budget = budgets.forInstance(integrationId)
  const posContext = serviceContext(now, budgets.paceOf(integrationId, connector))
  const call = (ok: boolean, failure?: FailureFields) =>
    (deps.breakers ?? SHARED_BREAKERS).record(
      env,
      { tenantId, integrationId },
      { kind: 'call', ok, failure },
    )
  let reading: Awaited<ReturnType<ServiceReader['readFloor']>>
  const started = Date.now()
  try {
    reading = await budget.run(() => connector.readFloor(posContext))
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'the floor could not be read'
    log.warn({ integrationId, venueId, err: error }, 'the floor could not be read')
    await call(false, failureOfError(error, Date.now() - started))
    return finish('failed', { kind: 'failed', reason }, {}, [{ code: FLOOR_NOTE.failed }])
  }
  // A definite busy says nothing of the connection: no failed call.
  if (reading.complete || reading.busy !== true) {
    await call(
      reading.complete,
      reading.complete ? undefined : readingFailure(true, Date.now() - started),
    )
  }
  if (!reading.complete) {
    // Rule 6: nothing is concluded. `applyFloor` would refuse it too; the run says so.
    log.warn(
      { integrationId, venueId, reason: reading.reason },
      'the floor reading was not complete',
    )
    return finish('failed', { kind: 'incomplete', reason: reading.reason }, {}, [
      { code: FLOOR_NOTE.incomplete },
    ])
  }

  let applied: Awaited<ReturnType<typeof applyFloor>>
  try {
    applied = await applyFloor(pool, authority, {
      integrationId,
      bid: link.bid,
      jobId: run.id,
      reading,
      capabilities: {
        ...connector.capabilities,
        electronicReceipt:
          connector.capabilities.electronicReceipt &&
          (!connector.capabilities.electronicReceiptFile || deps.receiptSender === true),
      },
      now: now(),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'the floor could not be written'
    log.error({ integrationId, venueId, err: error }, 'the floor could not be written')
    return finish('failed', { kind: 'failed', reason }, {}, [{ code: FLOOR_NOTE.failed }])
  }
  if (applied.kind === 'incomplete') {
    log.warn(
      { integrationId, venueId, reason: applied.reason },
      'the floor reading was not complete',
    )
    return finish('failed', { kind: 'incomplete', reason: applied.reason }, {}, [
      { code: FLOOR_NOTE.incomplete },
    ])
  }
  if (applied.kind === 'not_linked') {
    log.info({ integrationId, venueId, reason: applied.reason }, 'the floor read was skipped')
    return finish('completed', { kind: 'skipped', reason: applied.reason }, {}, [
      { code: FLOOR_NOTE.skipped },
    ])
  }

  // Verification, platform row 20: a vanished table pauses its sitting, a returned one lifts it.
  const context = {
    tenantId,
    venueId: applied.venueId,
    origin: 'worker',
    actor: { kind: 'integration', integrationId },
    jobId: run.id,
  } as const
  let paused = 0
  let lifted = 0
  let stepsRefused = 0
  const steps = [
    ...applied.vanished.map((tableId) => ({ type: 'floor.table_vanished', tableId })),
    ...applied.returned.map((tableId) => ({ type: 'floor.table_returned', tableId })),
  ]
  for (const step of steps) {
    try {
      const { result } = await applyService(pool, step, context)
      if (result.status === 'refused') {
        stepsRefused += 1
        log.warn({ code: result.code, step: step.type }, 'a floor step was refused')
      } else if (step.type === 'floor.table_vanished' && result.details.paused === true) {
        paused += 1
      } else if (step.type === 'floor.table_returned' && result.details.lifted === true) {
        lifted += 1
      }
    } catch (error) {
      stepsRefused += 1
      log.warn({ err: error, step: step.type }, 'a floor step failed')
    }
  }

  // D195 §4: the gone tables due are archived, less those still open for phones or held by a
  // payment (a later complete reading tries those again).
  let archived = 0
  let archiveLeft = 0
  let zonesArchived = 0
  for (let at = 0; at < applied.dueForArchive.length; at += MAX_GONE_TABLES) {
    const tableIds = applied.dueForArchive.slice(at, at + MAX_GONE_TABLES)
    try {
      const { result } = await applyService(pool, { type: 'floor.archive_gone', tableIds }, context)
      if (result.status === 'refused') {
        stepsRefused += 1
        log.warn({ code: result.code, step: 'floor.archive_gone' }, 'a floor step was refused')
      } else {
        archived += countOf(result.details.archived)
        archiveLeft += countOf(result.details.left)
        zonesArchived += countOf(result.details.zonesArchived)
      }
    } catch (error) {
      stepsRefused += 1
      log.warn({ err: error, step: 'floor.archive_gone' }, 'a floor step failed')
    }
  }

  // The owner's notifications (#960): how many new tables, and how many tables went this reading.
  const alertSteps = [
    ...(applied.newTables > 0
      ? [{ type: 'floor.tables_new', count: applied.newTables, integrationId } as const]
      : []),
    ...(applied.vanished.length > 0
      ? [{ type: 'floor.tables_gone', count: applied.vanished.length, integrationId } as const]
      : []),
  ]
  for (const step of alertSteps) {
    try {
      const { result } = await applyService(pool, step, context)
      if (result.status === 'refused') {
        stepsRefused += 1
        log.warn({ code: result.code, step: step.type }, 'a floor step was refused')
      }
    } catch (error) {
      stepsRefused += 1
      log.warn({ err: error, step: step.type }, 'a floor step failed')
    }
  }

  // The code files of the tables archived here or by the mirror go (the rows keep their codes).
  const retired = [...applied.retiredTokens]
  if (archived > 0) {
    retired.push(
      ...(await archivedCodeFiles(pool, authority, {
        venueId: applied.venueId,
        tableIds: applied.dueForArchive,
      }).catch((error: unknown) => {
        log.warn({ err: error }, 'the archived tables’ code files could not be read')
        return []
      })),
    )
  }
  if (retired.length > 0) await queueRetiredFiles(env, tenantId, applied.venueId, retired)
  // A zone archived or brought back (D198): the booking file offers the venue's zones.
  if (applied.zonesChanged || zonesArchived > 0) {
    await queueBookingFile(env, tenantId, applied.venueId)
  }

  // A held absence conclusion is said by `absence_held` (the history's "Held" badge and its line).
  const notes: RunNoteCode[] = [
    ...(applied.skippedClaimed > 0
      ? [{ code: FLOOR_NOTE.claimedElsewhere, count: applied.skippedClaimed }]
      : []),
    ...(applied.barsSkipped > 0
      ? [{ code: FLOOR_NOTE.barsUnkeyed, count: applied.barsSkipped }]
      : []),
  ]
  if (applied.held !== null) {
    log.warn(
      { integrationId, venueId, reason: applied.held.reason, wouldHide: applied.held.wouldHide },
      'the floor read held its absence conclusion',
    )
  }
  const counters = {
    tables_listed: applied.listed,
    tables_created: applied.tablesCreated,
    tables_updated: applied.tablesUpdated,
    tables_vanished: applied.vanished.length,
    tables_returned: applied.returned.length,
    tables_new: applied.newTables,
    tables_archived: archived,
    archive_left: archiveLeft,
    sittings_paused: paused,
    pauses_lifted: lifted,
    steps_refused: stepsRefused,
    bars_created: applied.barsCreated,
    bars_archived: applied.barsArchived,
    skipped_claimed: applied.skippedClaimed,
  }
  return finish(
    'completed',
    { kind: 'read', counters, notes },
    counters,
    notes,
    applied.held ?? undefined,
  )
}

/** A count from a command's answer: a whole number, or 0. */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Queues the token job that removes these code files (at most `MAX_RETIRED_TOKENS` a job). */
async function queueRetiredFiles(
  env: FloorEnvironment,
  tenantId: string,
  venueId: string,
  retired: readonly string[],
): Promise<void> {
  if (env.enqueue === undefined) return
  for (let at = 0; at < retired.length; at += MAX_RETIRED_TOKENS) {
    try {
      const tokens = prepareJob(JOB_NAMES.publishTableTokens, {
        tenantId,
        venueId,
        retired: retired.slice(at, at + MAX_RETIRED_TOKENS),
      })
      await env.enqueue(JOB_NAMES.publishTableTokens, tokens.data, {
        singletonKey: tokens.singletonKey,
        ...(tokens.group === undefined ? {} : { group: tokens.group }),
      })
    } catch (error) {
      // The tables are archived; only their files are late.
      env.log.error({ err: error }, 'the table token job could not be queued')
    }
  }
}

/** Queues the venue's booking file job (`publish-booking`, #577), after the change committed. */
async function queueBookingFile(
  env: FloorEnvironment,
  tenantId: string,
  venueId: string,
): Promise<void> {
  if (env.enqueue === undefined) return
  try {
    const booking = prepareJob(JOB_NAMES.publishBooking, { tenantId, venueId })
    await env.enqueue(JOB_NAMES.publishBooking, booking.data, {
      singletonKey: booking.singletonKey,
      ...(booking.group === undefined ? {} : { group: booking.group }),
    })
  } catch (error) {
    // The zones are written; only the booking file is late, until its next change.
    env.log.error({ err: error }, 'the booking file job could not be queued')
  }
}

/** The instance budgets of this process: the floor and table reads share them. */
export const SHARED_BUDGETS = new InstanceBudgets()

/** The mapped venues of the floor-reading kinds, with when each was last read. */
export async function floorTargets(pool: DbPool, sim: SimPolicy) {
  // `sim` is never scheduled in production (the job would refuse it anyway).
  const kinds = FLOOR_KINDS.filter((kind) => kind !== 'sim' || sim.env !== 'production')
  if (kinds.length === 0) return []
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const targets: {
    tenantId: string
    integrationId: string
    venueId: string
    lastReadAt: Date | null
  }[] = []
  for (const organisation of organisations) {
    const rows = await withTenant(pool, organisation.id, async (tx) => {
      const linked = await tx
        .select({ integrationId: integrations.id, venueId: tillVenueLinks.venueId })
        .from(integrations)
        .innerJoin(tillVenueLinks, eq(tillVenueLinks.integrationId, integrations.id))
        .innerJoin(venues, eq(venues.id, tillVenueLinks.venueId))
        .where(
          and(
            inArray(integrations.kind, [...kinds]),
            isNull(integrations.removedAt),
            isNull(venues.archivedAt),
          ),
        )
      const result: { integrationId: string; venueId: string; lastReadAt: Date | null }[] = []
      for (const row of linked) {
        if (row.venueId === null) continue
        const [last] = await tx
          .select({ at: jobRuns.createdAt })
          .from(jobRuns)
          .where(
            and(
              eq(jobRuns.integrationId, row.integrationId),
              eq(jobRuns.kind, FLOOR_RUN_KIND),
              sql`${jobRuns.details}->>'venue_id' = ${row.venueId}`,
            ),
          )
          .orderBy(desc(jobRuns.createdAt))
          .limit(1)
        result.push({
          integrationId: row.integrationId,
          venueId: row.venueId,
          lastReadAt: last?.at ?? null,
        })
      }
      return result
    })
    for (const row of rows) targets.push({ tenantId: organisation.id, ...row })
  }
  return targets
}

export const floorReadQueue = defineQueue({
  name: JOB_NAMES.floorRead,
  options: {
    policy: 'exclusive',
    queue: {
      retryLimit: 1,
      retryDelay: 60,
      expireInSeconds: 2 * 60,
      retentionSeconds: 30 * 60,
      deleteAfterSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 2 },
  },
})

/** The floor jobs: the read, and the tick that queues it. */
export function createFloorJobs(deps: FloorJobDeps): JobDefinition[] {
  const floorRead = defineJob<VenueSyncJob>({
    ...floorReadQueue,
    async handler(jobs: Job<VenueSyncJob>[], context: WorkerContext) {
      for (const job of jobs) {
        const parsed = VenueSyncJobSchema.safeParse(job.data)
        if (!parsed.success)
          throw new Error(`the ${JOB_NAMES.floorRead} job has an invalid payload`)
        const outcome = await readFloorOf(
          {
            pool: context.pool,
            log: context.log,
            now: context.now,
            enqueue: (name, data, options) => context.queue.send(name, data, options),
          },
          parsed.data,
          deps,
        )
        context.log.info({ outcome: outcome.kind, venueId: parsed.data.venueId }, 'floor read')
      }
    },
  })

  const floorReadTick = defineJob({
    name: JOB_NAMES.floorReadTick,
    schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
    options: {
      // The next tick comes soon enough; a missed one is not retried.
      queue: {
        retryLimit: 0,
        expireInSeconds: 120,
        retentionSeconds: 10 * 60,
        deleteAfterSeconds: 60 * 60,
      },
    },
    async handler(_jobs, context) {
      const now = context.now()
      const targets = await floorTargets(context.pool, deps.sim)
      let queued = 0
      for (const target of targets) {
        const due =
          target.lastReadAt === null ||
          now.getTime() - target.lastReadAt.getTime() >= FLOOR_READ_INTERVAL_MS
        if (!due) continue
        try {
          const job = prepareJob(JOB_NAMES.floorRead, {
            tenantId: target.tenantId,
            integrationId: target.integrationId,
            venueId: target.venueId,
          })
          const id = await context.queue.send(JOB_NAMES.floorRead, job.data, {
            singletonKey: job.singletonKey,
          })
          if (id !== null) queued += 1
        } catch (error) {
          context.log.warn({ err: error }, 'a floor read could not be queued')
        }
      }
      context.log[queued > 0 ? 'info' : 'debug']({ targets: targets.length, queued }, 'floor tick')
    },
  })

  return [floorRead, floorReadTick] as JobDefinition[]
}
