// One tracked run of a sync job: a `job_runs` row from start to finish, and what a failure means.
//
//   - credentials barsy refuses (401/403): the integration goes to `error` with the status code
//     `wrong_credentials`; the run fails and the job is NOT retried (retrying a wrong password only
//     risks locking the API user);
//   - a host this worker may not use, credentials that do not open, an integration without
//     credentials: the run fails with that reason and the job is not retried; the first two also
//     put the integration in `error`;
//   - anything else (a timeout, a server error, a database error): the run fails with the code
//     `run_failed` and the error is rethrown, so pg-boss retries per the queue's settings.
//
// A run with `failure: 'codes'` (the POS menu and table reads) stores a code (`note-codes.ts`) and
// never the error's text, a status or a POS id (#955, rule 3): those go to the log, which
// serializes an error safely. Any other run keeps the error's text, as before.

import { BarsyAuthError } from '@restro/barsy'
import type { AbsenceHeld } from '@restro/core'
import {
  type ApplyRejection,
  finishJobRun,
  startJobRun,
  updateIntegration,
} from '@restro/core/apply'
import { systemAuthority } from '@restro/core/system-authority'
import type { JobRun, RunNoteCode } from '@restro/db'
import { summarizeError } from '../errors'
import type { SyncEnvironment } from './context'
import { SyncError } from './errors'
import { SYNC_NOTE } from './note-codes'

/** What a job body reports when it finishes normally. */
export interface RunReport {
  readonly counters?: Record<string, number>
  /** Lines for the run's text (what was skipped, and why). */
  readonly notes?: readonly string[]
  /** True when a full pull did not conclude absence; the Integration tab reads it from the run. */
  readonly deletionCheckSkipped?: boolean
  /** Set when a complete full pull held its absence conclusion back (T62): why, and how much. */
  readonly absenceHeld?: AbsenceHeld
  /** Set when a full menu read held the tables' absence conclusion back (#1157). */
  readonly tablesHeld?: AbsenceHeld
  /** Set when a complete menu read was adopted although it changed the menu a lot (D191). */
  readonly menuChangedALot?: {
    readonly hidden: number
    readonly added: number
    readonly active: number
  }
  /**
   * What the run has to say as fixed codes, written into `details.note_codes` (#955); the run
   * history words them. Raw reasons stay in the log.
   */
  readonly noteCodes?: readonly RunNoteCode[]
  readonly refused?: readonly ApplyRejection[]
  /** `failed` for a run that ended without doing its work but is not an error to retry. */
  readonly status?: 'completed' | 'failed'
}

/** The status code the Integration tab translates (the web app owns the wording). */
export const WRONG_CREDENTIALS = 'wrong_credentials'

/** Why a run ended with a `SyncError`, as a status code for the Integration tab. */
function statusDetailFor(error: SyncError): string | null {
  switch (error.code) {
    case 'host_refused':
      return 'host_refused'
    case 'credentials_unreadable':
      return 'credentials_unreadable'
    default:
      return null
  }
}

/** The code a run that ended with a `SyncError` says. A `venue_not_mapped` is told by its field. */
export function failureCodeOf(error: SyncError): string {
  switch (error.code) {
    case 'integration_not_found':
      return SYNC_NOTE.integrationNotFound
    case 'no_credentials':
      return SYNC_NOTE.noCredentials
    case 'credentials_unreadable':
      return SYNC_NOTE.credentialsUnreadable
    case 'host_refused':
      return SYNC_NOTE.hostRefused
    case 'venue_not_mapped':
      return error.reason === 'roots_unknown'
        ? SYNC_NOTE.menuRootsUnknown
        : error.reason === 'roots_missing'
          ? SYNC_NOTE.menuRootsMissing
          : SYNC_NOTE.venueNotMapped
    default:
      return SYNC_NOTE.runFailed
  }
}

export async function trackedRun(
  env: Pick<SyncEnvironment, 'pool' | 'log' | 'now'>,
  target: {
    readonly tenantId: string
    /** Absent for a run that belongs to no integration (the publish jobs). */
    readonly integrationId?: string
    /** The venue of ours the run is for, when it is for one: the history names it (CF-09b). */
    readonly venueId?: string
    readonly kind: string
    /** What the run is the system's work for (#1273): the permission its row is opened and closed with. */
    readonly reason: 'sync' | 'publish' | 'purge'
    /**
     * How a failed run is written down. `codes` (the POS menu and table reads, #955): a note code
     * and nothing of the error. Absent: the error's text, as before (publish, purge, asset reads).
     */
    readonly failure?: 'codes'
  },
  body: (run: JobRun) => Promise<RunReport | undefined>,
): Promise<void> {
  const { tenantId, integrationId, venueId, reason } = target
  const authority = systemAuthority({ tenantId, reason })
  const run = await startJobRun(env.pool, authority, {
    kind: target.kind,
    ...(integrationId === undefined ? {} : { integrationId }),
    ...(venueId === undefined ? {} : { venueId }),
    startedAt: env.now(),
  })
  const finish = async (status: 'completed' | 'failed', report: RunReport) => {
    try {
      await finishJobRun(env.pool, authority, run.id, {
        status,
        ...(report.counters ? { counters: report.counters } : {}),
        ...(report.deletionCheckSkipped !== undefined
          ? { deletionCheckSkipped: report.deletionCheckSkipped }
          : {}),
        ...(report.absenceHeld !== undefined ? { absenceHeld: report.absenceHeld } : {}),
        ...(report.tablesHeld !== undefined ? { tablesHeld: report.tablesHeld } : {}),
        ...(report.menuChangedALot !== undefined
          ? { menuChangedALot: report.menuChangedALot }
          : {}),
        summary: (report.notes ?? []).join('\n'),
        ...(report.noteCodes !== undefined ? { noteCodes: report.noteCodes } : {}),
        refused: report.refused ?? [],
        finishedAt: env.now(),
      })
    } catch (error) {
      // The original outcome matters more than a failure to write it down.
      env.log.error({ err: error, runId: run.id }, 'could not finish the job run')
    }
  }
  const markIntegration = async (detail: string) => {
    if (integrationId === undefined) return
    try {
      const sync = systemAuthority({ tenantId, reason: 'sync' })
      await updateIntegration(env.pool, sync, integrationId, {
        status: 'error',
        statusDetail: detail,
        lastCheckedAt: env.now(),
      })
    } catch (error) {
      env.log.error({ err: error, runId: run.id }, 'could not set the integration status')
    }
  }

  try {
    const report = (await body(run)) ?? {}
    await finish(report.status ?? 'completed', report)
  } catch (error) {
    // A failed run stores a code and nothing of the error: its message, a status or a POS id go to
    // the log only (#955, rule 3).
    const byCode = target.failure === 'codes'
    const failed = (code: string, text: string) =>
      finish('failed', byCode ? { noteCodes: [{ code }] } : { notes: [text] })
    if (error instanceof BarsyAuthError) {
      env.log.warn({ runId: run.id, status: error.status }, 'the POS refused the credentials')
      await markIntegration(WRONG_CREDENTIALS)
      await failed(
        SYNC_NOTE.credentialsRefused,
        `barsy refused the credentials (HTTP ${error.status})`,
      )
      return
    }
    if (error instanceof SyncError && error.code !== 'aborted') {
      env.log.warn({ runId: run.id, code: error.code, err: error }, 'a sync run could not start')
      const detail = statusDetailFor(error)
      if (detail !== null) await markIntegration(detail)
      await failed(failureCodeOf(error), error.message)
      return
    }
    env.log.error({ runId: run.id, err: error }, 'a sync run failed')
    await failed(SYNC_NOTE.runFailed, summarizeError(error))
    throw error
  }
}
