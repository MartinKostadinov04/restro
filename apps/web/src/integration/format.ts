// Small pure helpers of the Integration tab's components: how long a run took, which counters
// to list, and whether a run skipped its deletion check.
import type { RunView } from '@/server/integration/view'

/** The counters a run's row lists, in this order, when the run has them. */
export const COUNTER_KEYS = [
  'articles_seen',
  'categories_seen',
  'created',
  'updated',
  'unchanged',
  'missing',
  'deleted',
  'reactivated',
  'failed_pages',
  'refused_writes',
  'items_held',
  // An operator's test catalogue (`catalogue_upload`, #895).
  'sections',
  'items',
  'retired',
  'venues',
  'languages',
  // A table read (`floor_read`).
  'tables_listed',
  'tables_created',
  'tables_updated',
  'tables_vanished',
  'tables_returned',
  'tables_new',
  'tables_archived',
  'archive_left',
] as const

export type CounterKey = (typeof COUNTER_KEYS)[number]

/** The counters of a run that the tab knows how to label, in display order. */
export function listedCounters(
  counters: RunView['counters'],
): { key: CounterKey; value: number }[] {
  return COUNTER_KEYS.flatMap((key) => {
    const value = counters[key]
    return typeof value === 'number' ? [{ key, value }] : []
  })
}

/** Milliseconds between start and finish, or null while the run has not finished. */
export function runDurationMs(run: Pick<RunView, 'startedAt' | 'finishedAt'>): number | null {
  if (run.startedAt === null || run.finishedAt === null) return null
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt)
  return Number.isFinite(ms) ? Math.max(0, ms) : null
}

/** A duration split for the message "{minutes} min {seconds} s" (minutes 0 means seconds only). */
export function splitDuration(ms: number): { minutes: number; seconds: number } {
  const total = Math.max(0, Math.round(ms / 1000))
  return { minutes: Math.floor(total / 60), seconds: total % 60 }
}

/**
 * The sync records `deletionCheckSkipped` in the run's details when it did not conclude absence
 * (rule 6: a failed page, or several mapped venues). Runs recorded before the flag are matched by
 * the text "deletion check skipped: …": in the notes, or in the error summary of a run without
 * details.
 */
export function deletionCheckSkipped(run: Pick<RunView, 'details' | 'errorSummary'>): boolean {
  const details = run.details
  if (details !== null && details.deletionCheckSkipped !== undefined) {
    return details.deletionCheckSkipped === true
  }
  const pattern = /deletion check skipped/i
  if (details !== null) return details.notes.some((note) => pattern.test(note))
  return run.errorSummary !== null && pattern.test(run.errorSummary)
}

/** The refusal codes the history explains in words; others are shown as "Refused" plus the code. */
export const KNOWN_REFUSAL_CODES = [
  'less_cautious',
  'layer_not_allowed',
  'unknown_field',
  'not_linked',
  'unknown_node',
  'unknown_link',
  'link_taken',
  'already_linked',
] as const

export function isKnownRefusalCode(code: string): code is (typeof KNOWN_REFUSAL_CODES)[number] {
  return (KNOWN_REFUSAL_CODES as readonly string[]).includes(code)
}

/**
 * The note codes the history words (`details.note_codes`: the floor read's, #942, and the menu, tables and catalogue reads', #955). A code it does
 * not know is said with a neutral line, never shown as it is.
 */
export const KNOWN_NOTE_CODES = [
  'floor_paused',
  'floor_skipped',
  'floor_refused',
  'floor_incomplete',
  'floor_failed',
  'floor_claimed_elsewhere',
  'floor_bars_unkeyed',
  'run_interrupted',
  'venue_list_unread',
  'category_tree_unread',
  'full_read_deferred',
  'categories_changed',
  'menu_settings_changed',
  'full_read_just_ran',
  'full_read_already_queued',
  'full_read_queued',
  'read_skipped_busy',
  'tables_read_later',
  'deletion_check_pages_failed',
  'deletion_check_no_catalogue',
  'changes_read_meanwhile',
  'alert_raised',
  'alert_failed',
  'table_codes_late',
  'tables_unread',
  'credentials_refused',
  'integration_not_found',
  'no_credentials',
  'credentials_unreadable',
  'venue_not_mapped',
  'menu_roots_unknown',
  'menu_roots_missing',
  'host_refused',
  'run_failed',
  'upload_gone',
  'upload_not_a_file',
  'upload_too_big',
  'upload_in_production',
  'upload_not_simulated',
  'upload_wrong_venue',
  'upload_not_operator',
  'upload_base_unreadable',
  'upload_file_invalid',
  'upload_name_taken',
  'upload_no_folder',
  'upload_host_refused',
  'upload_token_refused',
  'upload_refused',
  'upload_unconfirmed',
] as const

export function isKnownNoteCode(code: string): code is (typeof KNOWN_NOTE_CODES)[number] {
  return (KNOWN_NOTE_CODES as readonly string[]).includes(code)
}
