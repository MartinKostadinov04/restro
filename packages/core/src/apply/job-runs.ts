// Writers of `job_runs` (brief S2-03b): one row per run of a sync job, with its counters. Not the
// menu document, so no apply(); only this folder may import the write side of the database.
//
// What a run records: status, counters, and a short text for people (`error_summary`): why it
// failed, or what a completed run skipped ("deletion check skipped: 1 page failed") and which
// writes apply() refused. The text is scrubbed here, whoever calls: URLs (their query strings
// hold keys and ids) are removed, and it is cut to a fixed length. A run also gets structured
// `details` (its notes, one per line, and the refused writes as node / field / code) that the
// Integration tab reads; the text stays for runs recorded before `details` existed.

import { type DbPool, type JobRun, type JobRunDetails, jobRuns, type RunNoteCode } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, eq, lte, sql } from 'drizzle-orm'

import type { Authority } from '../access'
import { isId, newId } from '../ids'
import type { AbsenceHeld } from '../sync/absence-hold'
import type { ApplyRejection } from './apply'
import { type RunPurpose, requireJob, requireRunOf } from './place-check'
import { ProvisionError } from './provision'

const KIND_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
const MAX_SUMMARY_LENGTH = 2000
const MAX_REFUSED_REASONS = 5
/** At most this many notes and this many refused writes are kept in `details`. */
export const MAX_DETAIL_ENTRIES = 200

/** What `startJobRun` needs. */
export interface StartJobRunInput {
  /** `barsy_connect`, `barsy_full_pull`, … : lower-case with underscores. */
  readonly kind: string
  /** The integration the run belongs to, if any. */
  readonly integrationId?: string
  /** The venue of ours the run is for, if any: kept in `details.venue_id` (CF-09b). */
  readonly venueId?: string
  readonly startedAt?: Date
}

/**
 * Opens a run (status `running`) and returns its `jb_` id, which the run's change sets carry. Each
 * kind of run is one job's (`requireRunOf`).
 */
export async function startJobRun(
  pool: DbPool,
  authority: Authority<RunPurpose>,
  input: StartJobRunInput,
): Promise<JobRun> {
  const { tenantId } = authority
  if (!isId('tn', tenantId)) throw new ProvisionError('invalid_input', 'tenantId must be a tn_ id')
  if (!KIND_PATTERN.test(input.kind)) {
    throw new ProvisionError('invalid_input', 'a job kind is lower-case words joined by _')
  }
  if (input.integrationId !== undefined && !isId('in', input.integrationId)) {
    throw new ProvisionError('invalid_input', 'integrationId must be an in_ id')
  }
  if (input.venueId !== undefined && !isId('vn', input.venueId)) {
    throw new ProvisionError('invalid_input', 'venueId must be a vn_ id')
  }
  return withTenantWrite(pool, tenantId, async (tx) => {
    await requireRunOf(tx, authority, input.kind, input.venueId ?? null)
    const [row] = await tx
      .insert(jobRuns)
      .values({
        id: newId('jb'),
        tenantId,
        integrationId: input.integrationId ?? null,
        kind: input.kind,
        status: 'running',
        startedAt: input.startedAt ?? new Date(),
        // Said at the start, so the history names the venue of a run that is still going.
        ...(input.venueId !== undefined
          ? { details: { notes: [], refused: [], venue_id: input.venueId } }
          : {}),
      })
      .returning()
    if (!row) throw new ProvisionError('invalid_input', 'the job run was not created')
    return row
  })
}

/** How a run ended. */
export interface FinishJobRunInput {
  readonly status: 'completed' | 'failed'
  /** Whole numbers only (categories seen, created, updated, unchanged, missing, …). */
  readonly counters?: Readonly<Record<string, number>>
  /**
   * Why it failed, or what it skipped. Scrubbed and cut to 2000 characters; each line also
   * becomes a note in `details`.
   */
  readonly summary?: string
  /** More lines for `details.notes` (the summary's lines come first). */
  readonly notes?: readonly string[]
  /** The writes apply() refused, copied from its results (`ApplyResult.rejected`). */
  readonly refused?: readonly ApplyRejection[]
  /** True when a full pull did not conclude absence; written into `details` when given. */
  readonly deletionCheckSkipped?: boolean
  /**
   * Set when a complete full pull held its absence conclusion back (empty or sharply smaller read,
   * T62); written into `details.absence_held` as `{ reason, would_hide, active }`.
   */
  readonly absenceHeld?: AbsenceHeld
  /**
   * Set when a full menu read held the tables' absence conclusion back (#1157); written into
   * `details.tables_held` as `{ reason, would_hide, active }`.
   */
  readonly tablesHeld?: AbsenceHeld
  /**
   * Set when a complete menu read was adopted although it changed the menu a lot (D191): how many
   * items it took away, how many it added and how many were on the menu before. Written into
   * `details.menu_changed_a_lot`; the run history words it in the reader's language.
   */
  readonly menuChangedALot?: {
    readonly hidden: number
    readonly added: number
    readonly active: number
  }
  /**
   * What the run has to say as fixed codes (lower-case words joined by `_`) with a count where one
   * belongs, written into `details.note_codes`; the run history words each in the reader's
   * language (#942). A run that writes these keeps raw reasons (an error's message) out of its
   * notes and summary: they stay in the server's log.
   */
  readonly noteCodes?: readonly RunNoteCode[]
  /** The venue of ours the run was for; written into `details.venue_id` (CF-09b). */
  readonly venueId?: string
  readonly finishedAt?: Date
}

/** Removes what must never be stored: URLs (query strings, keys, user info) and control characters. */
export function scrubSummary(text: string): string {
  const clean = [...text.replace(/\bhttps?:\/\/\S+/gi, '[url]')]
    .map((char) => {
      const code = char.charCodeAt(0)
      return code < 32 && code !== 10 ? ' ' : char
    })
    .join('')
  return clean.length > MAX_SUMMARY_LENGTH ? `${clean.slice(0, MAX_SUMMARY_LENGTH - 3)}...` : clean
}

/** "3 writes refused: price_locked x2, unknown_link x1. First: …" */
export function describeRefused(refused: readonly ApplyRejection[]): string | null {
  if (refused.length === 0) return null
  const byCode = new Map<string, number>()
  for (const rejection of refused) byCode.set(rejection.code, (byCode.get(rejection.code) ?? 0) + 1)
  const codes = [...byCode].map(([code, count]) => `${code} x${count}`).join(', ')
  const reasons = refused
    .slice(0, MAX_REFUSED_REASONS)
    .map((rejection) => `${rejection.code}: ${rejection.reason}`)
    .join(' | ')
  return `${refused.length} write${refused.length === 1 ? '' : 's'} refused (${codes}). ${reasons}`
}

/** The structured record of a run: notes (one per line of text) and the refused writes. */
export function buildJobRunDetails(
  lines: readonly string[],
  refused: readonly ApplyRejection[],
): JobRunDetails {
  const notes = lines
    .flatMap((line) => line.split('\n'))
    .map((line) => scrubSummary(line).trim())
    .filter((line) => line !== '')
    .slice(0, MAX_DETAIL_ENTRIES)
  return {
    notes,
    refused: refused.slice(0, MAX_DETAIL_ENTRIES).map((rejection) => ({
      nodeRef: rejection.nodeRef ?? null,
      ...(rejection.fieldKey !== undefined ? { fieldKey: rejection.fieldKey } : {}),
      code: rejection.code,
    })),
  }
}

/**
 * Closes a run: status, counters, the text for people and the structured `details`. Refused
 * writes add `refused_writes` and `refused_<code>` counters and a line to the text. Returns the
 * row, or null when the tenant has no such run. Only the job the run belongs to may close it.
 */
export async function finishJobRun(
  pool: DbPool,
  authority: Authority<RunPurpose>,
  jobRunId: string,
  input: FinishJobRunInput,
): Promise<JobRun | null> {
  const { tenantId } = authority
  if (!isId('tn', tenantId)) throw new ProvisionError('invalid_input', 'tenantId must be a tn_ id')
  if (!isId('jb', jobRunId)) throw new ProvisionError('invalid_input', 'jobRunId must be a jb_ id')
  if (input.venueId !== undefined && !isId('vn', input.venueId)) {
    throw new ProvisionError('invalid_input', 'venueId must be a vn_ id')
  }
  for (const note of input.noteCodes ?? []) {
    if (!KIND_PATTERN.test(note.code)) {
      throw new ProvisionError('invalid_input', 'a note code is lower-case words joined by _')
    }
    if (note.count !== undefined && (!Number.isSafeInteger(note.count) || note.count < 0)) {
      throw new ProvisionError('invalid_input', `note ${note.code} needs a whole count`)
    }
  }
  const counters: Record<string, number> = {}
  for (const [name, value] of Object.entries(input.counters ?? {})) {
    if (!Number.isSafeInteger(value)) {
      throw new ProvisionError('invalid_input', `counter ${name} must be a whole number`)
    }
    counters[name] = value
  }
  const refused = input.refused ?? []
  if (refused.length > 0) {
    counters.refused_writes = (counters.refused_writes ?? 0) + refused.length
    for (const rejection of refused) {
      const name = `refused_${rejection.code}`
      counters[name] = (counters[name] ?? 0) + 1
    }
  }
  const lines = [input.summary, describeRefused(refused)].filter(
    (line): line is string => line !== undefined && line !== null && line !== '',
  )
  const summary = lines.length === 0 ? null : scrubSummary(lines.join('\n'))
  // The refused-writes line is in `details.refused` already; the notes are the rest.
  const details: JobRunDetails = {
    ...buildJobRunDetails(
      [...(input.summary ? [input.summary] : []), ...(input.notes ?? [])],
      refused,
    ),
    ...(input.deletionCheckSkipped !== undefined
      ? { deletionCheckSkipped: input.deletionCheckSkipped }
      : {}),
    ...(input.absenceHeld !== undefined
      ? {
          absence_held: {
            reason: input.absenceHeld.reason,
            would_hide: input.absenceHeld.wouldHide,
            active: input.absenceHeld.active,
          },
        }
      : {}),
    ...(input.tablesHeld !== undefined
      ? {
          tables_held: {
            reason: input.tablesHeld.reason,
            would_hide: input.tablesHeld.wouldHide,
            active: input.tablesHeld.active,
          },
        }
      : {}),
    ...(input.menuChangedALot !== undefined
      ? {
          menu_changed_a_lot: {
            hidden: input.menuChangedALot.hidden,
            added: input.menuChangedALot.added,
            active: input.menuChangedALot.active,
          },
        }
      : {}),
    ...(input.noteCodes !== undefined && input.noteCodes.length > 0
      ? {
          note_codes: input.noteCodes.slice(0, MAX_DETAIL_ENTRIES).map((note) => ({
            code: note.code,
            ...(note.count !== undefined ? { count: note.count } : {}),
          })),
        }
      : {}),
    ...(input.venueId !== undefined ? { venue_id: input.venueId } : {}),
  }
  return withTenantWrite(pool, tenantId, async (tx) => {
    // A run's kind and venue never change, so reading them takes no lock.
    const [run] = await tx
      .select({ kind: jobRuns.kind, details: jobRuns.details })
      .from(jobRuns)
      .where(eq(jobRuns.id, jobRunId))
    if (run === undefined) return null
    const openedFor = run.details?.venue_id ?? null
    await requireRunOf(tx, authority, run.kind, openedFor ?? input.venueId ?? null)
    if (input.venueId !== undefined && input.venueId !== openedFor) {
      await requireRunOf(tx, authority, run.kind, input.venueId)
    }
    const [row] = await tx
      .update(jobRuns)
      .set({
        status: input.status,
        counters,
        errorSummary: summary,
        details,
        finishedAt: input.finishedAt ?? new Date(),
      })
      .where(and(eq(jobRuns.id, jobRunId), eq(jobRuns.status, 'running')))
      .returning()
    return row ?? null
  })
}

/**
 * How long after its start a run still `running` counts as stuck (#821). Longer than any queue job
 * may hold a run (the worker's test pins it against every job's expiry): by then the job that
 * opened it has expired, or its worker is gone, and nothing will finish the row.
 */
export const JOB_RUN_STUCK_AFTER_MS = 2 * 60 * 60_000

/** The note a stuck run is failed with (`details.note_codes`); the run history words it. */
export const RUN_INTERRUPTED_NOTE = 'run_interrupted'

/**
 * Fails the tenant's runs left `running` since `JOB_RUN_STUCK_AFTER_MS` before `now` (#821, T58):
 * a worker that stopped mid-run, or a handler that hung, leaves its row `running` for ever. Each
 * gets `failed`, its finish time, and the note `run_interrupted` beside the details it had. A run
 * that does come back later cannot overwrite this (`finishJobRun` changes only a `running` row).
 * Answers how many it failed.
 */
export async function failStuckJobRuns(
  pool: DbPool,
  authority: Authority<'upkeep'>,
  now: Date = new Date(),
): Promise<number> {
  const { tenantId } = authority
  if (!isId('tn', tenantId)) throw new ProvisionError('invalid_input', 'tenantId must be a tn_ id')
  const startedBefore = new Date(now.getTime() - JOB_RUN_STUCK_AFTER_MS)
  const note = JSON.stringify([{ code: RUN_INTERRUPTED_NOTE }])
  return withTenantWrite(pool, tenantId, async (tx) => {
    requireJob(authority, 'upkeep', null)
    const rows = await tx
      .update(jobRuns)
      .set({
        status: 'failed',
        finishedAt: now,
        details: sql`coalesce(${jobRuns.details}, '{"notes":[],"refused":[]}'::jsonb)
          || jsonb_build_object('note_codes',
               coalesce(${jobRuns.details} -> 'note_codes', '[]'::jsonb) || ${note}::jsonb)`,
      })
      .where(and(eq(jobRuns.status, 'running'), lte(jobRuns.startedAt, startedBefore)))
      .returning({ id: jobRuns.id })
    return rows.length
  })
}
