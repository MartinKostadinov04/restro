// The fixed codes a sync run says in `details.note_codes` (#955, after #942's floor read). The run
// history words each one in the reader's language (`integration.history.noteCodes.<code>` in the
// web app's messages; the web's `KNOWN_NOTE_CODES` lists them). A run never stores a raw reason,
// an error's message, a status or a POS id: those go to the log (rule 3).

export const SYNC_NOTE = {
  // The menu and tables reads.
  venueListUnread: 'venue_list_unread',
  /** `count`: the venues whose category tree could not be read. */
  categoryTreeUnread: 'category_tree_unread',
  /** `count`: the seconds until the full read starts again. */
  fullReadDeferred: 'full_read_deferred',
  categoriesChanged: 'categories_changed',
  menuSettingsChanged: 'menu_settings_changed',
  fullReadJustRan: 'full_read_just_ran',
  fullReadAlreadyQueued: 'full_read_already_queued',
  fullReadQueued: 'full_read_queued',
  readSkippedBusy: 'read_skipped_busy',
  tablesReadLater: 'tables_read_later',
  deletionCheckPagesFailed: 'deletion_check_pages_failed',
  deletionCheckNoCatalogue: 'deletion_check_no_catalogue',
  /** `count`: the entries an incremental read updated meanwhile. */
  changesReadMeanwhile: 'changes_read_meanwhile',
  alertRaised: 'alert_raised',
  alertFailed: 'alert_failed',
  tableCodesLate: 'table_codes_late',
  tablesUnread: 'tables_unread',
  // Why a run failed.
  credentialsRefused: 'credentials_refused',
  integrationNotFound: 'integration_not_found',
  noCredentials: 'no_credentials',
  credentialsUnreadable: 'credentials_unreadable',
  venueNotMapped: 'venue_not_mapped',
  menuRootsUnknown: 'menu_roots_unknown',
  menuRootsMissing: 'menu_roots_missing',
  hostRefused: 'host_refused',
  runFailed: 'run_failed',
} as const

/** What a test catalogue upload (`catalogue_upload`, operator only) says. */
export const UPLOAD_NOTE = {
  gone: 'upload_gone',
  notAFile: 'upload_not_a_file',
  /** `count`: the limit in MiB. */
  tooBig: 'upload_too_big',
  inProduction: 'upload_in_production',
  notSimulated: 'upload_not_simulated',
  wrongVenue: 'upload_wrong_venue',
  notOperator: 'upload_not_operator',
  baseUnreadable: 'upload_base_unreadable',
  /** Also keeps the loader's own message as a text note. */
  fileInvalid: 'upload_file_invalid',
  nameTaken: 'upload_name_taken',
  noFolder: 'upload_no_folder',
  hostRefused: 'upload_host_refused',
  tokenRefused: 'upload_token_refused',
  refused: 'upload_refused',
  unconfirmed: 'upload_unconfirmed',
} as const
