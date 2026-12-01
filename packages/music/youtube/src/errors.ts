/** Why a call to the music service did not answer with results. */
export type MusicFailure =
  /** The service answered 429 or 5xx, or the connection failed: a later try may work. */
  | 'temporary'
  /**
   * The day's quota is gone at the service's end. We ration below its ceiling ourselves, so this
   * means the ration was wrong or something else spent the key's day: the caller stops asking
   * until the service's quota day turns over.
   */
  | 'quota'
  /** The key is missing, wrong or restricted: nothing a retry fixes. */
  | 'configuration'
  /** The page token we sent is no longer valid: the results moved on. */
  | 'page'
  /** The answer did not match the shape its documentation states (Zod at the boundary). */
  | 'malformed'

/**
 * A call to the music service that did not answer. It carries no guest text: the words a guest
 * reads are the web app's, in the guest's language, and this package holds no copy (D182 point 6
 * is the one thing the screen must name, and it is the provider's mark, not an error).
 *
 * `reason` is the service's own machine code where it gave one, stripped to letters, digits and
 * underscores and cut short, so a log line can say which restriction it was without carrying
 * anything of the key. Ported from the MVP, which already stripped it for the same reason.
 */
export class MusicServiceError extends Error {
  constructor(
    readonly failure: MusicFailure,
    readonly reason: string = '',
  ) {
    super(`the music service did not answer: ${failure}${reason === '' ? '' : ` (${reason})`}`)
    this.name = 'MusicServiceError'
  }
}

/** The service's own reason code, safe to log: letters, digits and underscores, 80 at most. */
export function safeReason(value: unknown): string {
  return String(value ?? '')
    .replace(/[^a-zA-Z0-9_]/g, '')
    .slice(0, 80)
}
