// What an action of Tonight answers when it may not run, one copy for its writes and for the reads
// that take a PIN. Not a 'use server' file: nothing here is an action.
import type { Refusal, RefusalDetail } from '../action'
import type { TonightResult } from './tables'

/** The one answer, by what the person can do about it. */
export function refusedWrite(
  why: readonly Refusal[],
  detail: RefusalDetail = {},
): Extract<TonightResult, { ok: false }> {
  const first = (
    [
      'failed',
      'invalid',
      'device_waiting',
      'pin_wrong',
      'not_shared_device',
      'venue_missing',
      'module_off',
      'actor_unknown',
      'pin_required',
      'own_sign_in_required',
    ] as const
  ).find((reason) => why.includes(reason))
  // Whoever doesn't hold it is told so, never sent to sign in again first.
  const error =
    first ??
    (why.length === 1 && why[0] === 'sign_in_again' ? 'sign_in_again' : 'permission_denied')
  return { ok: false, error, ...detail }
}
