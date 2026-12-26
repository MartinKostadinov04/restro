// The record a writer leaves in the Log when whoever called it owes one (D211, #1226). Most
// writers of menus, tables, areas, venues, the organisation and its systems store no actor: for the
// venue's own people nothing says who did it, and that stays as it is (a change of the menu
// languages is the exception: `LanguageTrace` records everyone, D218). A change by Restro's team
// has to be readable, so the caller hands the writer a trace, and the writer calls it inside its
// own transaction once the change is made: the line is saved with the change or neither is.
//
// The trace is the caller's function, as `TablesOwedJobs` and `ArchiveChecks` are: the Log is the
// service side's table, which this folder names nowhere (the write-target guard) and imports
// nothing of (`core-service-only-from-service-callers`). `restroTrace` in core/service makes it.

import type { WriteTx } from '@restro/db/write'

/** What a change touched, one word of the Log's line each. */
export const CHANGED_PARTS = [
  'menus',
  'tables',
  'areas',
  'venue',
  'organization',
  'system',
  'modules',
  'sync',
  'publish',
  'features',
] as const

/** One word of what a change touched. */
export type ChangedPart = (typeof CHANGED_PARTS)[number]

/** One change to record. */
export type TracedChange =
  /** Something of one venue; `venueId` null when it is the whole organisation's. */
  | { readonly venueId: string | null; readonly what: ChangedPart }
  /** The venue itself was made, deleted (archived, D76) or brought back. */
  | {
      readonly venueId: string
      readonly what: 'venue_created' | 'venue_deleted' | 'venue_restored'
    }

/**
 * Records a change inside its own transaction. A writer calls it only when it changed something,
 * and never catches what it throws: a record that cannot be written rolls the change back.
 */
export type ChangeTrace = (tx: WriteTx, change: TracedChange) => Promise<void>
