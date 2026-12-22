// A read of Tonight that never reached the server (no connection, RR-O32, RR-O47) is a failed read,
// not an unhandled rejection: the screen shows its calm retry line, as for a write that did not get
// through (`run.tsx`). A redirect (the sign-in ran out) is the router's, so it is passed on.
import { unstable_rethrow } from 'next/navigation'

/**
 * A read that broke: it never got an answer (`readAttempt`), or the server's own read threw (what
 * Tonight's reads answer then, `read-scope.ts`). A refusal is `{ ok: false }` and nothing more.
 */
export const READ_FAILED = { ok: false, error: 'failed' } as const

/**
 * True when the read broke, on the way or at the server, so it says nothing of what was asked for
 * and may be tried again; false for an answer, a refusal included. Asked by its shape: an answer
 * from the server is never the same object as `READ_FAILED`.
 */
export function readFailed(result: { readonly ok: boolean }): result is typeof READ_FAILED {
  return !result.ok && 'error' in result && result.error === READ_FAILED.error
}

/** The answer of `read`, or `READ_FAILED` when its promise rejected. */
export async function readAttempt<R>(read: () => Promise<R>): Promise<R | typeof READ_FAILED> {
  try {
    return await read()
  } catch (error) {
    unstable_rethrow(error)
    return READ_FAILED
  }
}
