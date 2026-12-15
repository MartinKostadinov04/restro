// Errors the sync raises on purpose. Their messages are written for people, but a run never stores
// them (#955): a run's history says a failure by a fixed code (`sync/note-codes.ts`), and the
// message goes to the log. They never hold a host's query string, a credential or a key.

export type SyncErrorCode =
  /** The tenant has no such integration (or it is not a barsy one). */
  | 'integration_not_found'
  /** The integration holds no credentials yet. */
  | 'no_credentials'
  /** The host is not allowed in this environment (rule 9). */
  | 'host_refused'
  /** The sealed credentials do not open (sealed for another key, host or integration). */
  | 'credentials_unreadable'
  /** The venue is not mapped to a barsy venue with a catalogue root. */
  | 'venue_not_mapped'
  /** Shutting down: the job stops early and is retried. */
  | 'aborted'

/** Why a venue counts as not mapped (`venue_not_mapped`): the run history words each apart. */
export type VenueNotMappedReason =
  /** No link to a venue of the till. */
  | 'not_linked'
  /** Linked, but the till's menu roots for it are not known yet. */
  | 'roots_unknown'
  /** None of the roots the till designates is in the venue's category tree. */
  | 'roots_missing'

/** A failure that retrying will not fix; the job records it and ends without a retry. */
export class SyncError extends Error {
  override name = 'SyncError'
  readonly code: SyncErrorCode
  /** Set for `venue_not_mapped`: which of its cases this is. Read it, never the message text. */
  readonly reason: VenueNotMappedReason | undefined

  constructor(
    code: SyncErrorCode,
    message: string,
    options?: ErrorOptions & { readonly reason?: VenueNotMappedReason },
  ) {
    super(message, options)
    this.code = code
    this.reason = options?.reason
  }
}
