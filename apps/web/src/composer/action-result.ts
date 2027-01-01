// What a composer server action answers. Lives outside actions.ts because a 'use server' file may
// export async functions only. The client shows `error` as a toast (messages `composer.errors`)
// and the optimistic change rolls back by itself.

import type { Refusal } from '@/server/action'
import type { UndoStep } from '@/server/item-sheet/plan'

/**
 * - `not_found`: the venue, menu or node is not the signed-in organisation's (or is gone);
 * - `invalid`: the request is malformed or asks for something the rules forbid;
 * - `not_allowed`: the person's role does not include this;
 * - `till_venue`: the venue has a till, which is where its items come from (D66): items made by
 *   hand are for venues without one, and only those can be renamed inline or deleted (D89);
 * - `till_section`: the section mirrors a category of the till: it can be hidden, never deleted
 *   (D92; the venue's own sections can be);
 * - `rejected`: apply() refused an op (for example a move that would nest sections too deep);
 * - `stale`: an Undo found the thing changed since (a deleted item or section that is no longer
 *   deleted): it is left as it is, never written over;
 * - `attribute_name_taken`: another attribute of the venue already has that name in some language
 *   (#1447);
 * - `failed`: something broke on the server (logged there).
 */
export type ActionErrorCode =
  | 'not_found'
  | 'invalid'
  | 'not_allowed'
  | 'till_venue'
  | 'till_section'
  | 'rejected'
  | 'stale'
  | 'attribute_name_taken'
  | 'failed'

/**
 * The answer of a composer action. `warning: 'live_not_queued'` means the change was saved but
 * the job that tells guests could not be queued: guests follow within a few minutes anyway.
 */
export type ActionResult =
  | {
      readonly ok: true
      readonly warning?: 'live_not_queued'
      /** What takes the change back, where putting the names back would not (#1370). */
      readonly undo?: readonly UndoStep[]
    }
  | { readonly ok: false; readonly error: ActionErrorCode }

/** What the refusals of `action()` say in the composer's own answers (tags and sold out too). */
export function refused(why: readonly Refusal[]): ActionResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  if (why.every((reason) => reason === 'venue_missing')) return { ok: false, error: 'not_found' }
  return { ok: false, error: 'not_allowed' }
}
