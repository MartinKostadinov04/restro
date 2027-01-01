// What the Table manager's reads ask before they answer (D212): that the signed-in person may open
// Tables at this venue, and may open its codes. Each answer is a proof for that one venue, which the
// reads themselves need, so a screen, a download or a refresh that skips the question does not
// compile. The writes ask again, inside their own transaction (`placeAuthorityOf`).
import type { Can } from '@restro/core'
import { readStanding } from '@restro/core/service'

import type { Refusal } from '../action'
import { getPool } from '../db'
import type { SignInAt } from '../menu-authority'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'
import type { TablesActionResult, TagActionResult } from './view'

/** What a person may read of a venue's tables; null for what they may not. */
export interface TablesReads {
  readonly see: Can<'tables.see'> | null
  readonly codes: Can<'codes.see'> | null
}

/** Asks both in one read of the person's roles. */
export async function tablesReadsOf(signIn: SignInAt): Promise<TablesReads> {
  const { tenantId, venueId } = signIn
  const [actor, facts] = await Promise.all([signedInActor(signIn), factsOfSignIn(signIn)])
  const { access } = await readStanding(getPool(), { tenantId, actor, facts })
  return {
    see: access.check('tables.see', { venueId }),
    codes: access.check('codes.see', { venueId }),
  }
}

type Failure = Extract<TablesActionResult, { ok: false }>

/** What an action of the tab answers when it may not run: the first of these. */
export function refusedTables(why: readonly Refusal[]): Failure {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  if (why.includes('venue_missing')) return { ok: false, error: 'not_found' }
  // A shared tablet works Tonight; a password typed on it opens nothing here (RR-84).
  // Nor does one for somebody whose roles don't have the permission.
  if (why.includes('own_sign_in_required') || why.includes('not_allowed')) {
    return { ok: false, error: 'forbidden' }
  }
  if (why.includes('sign_in_again')) return { ok: false, error: 'sign_in_again' }
  return { ok: false, error: 'forbidden' }
}

/** The same for a tag, a link and Remove now, which say a missing permission as the service path does. */
export function refusedTag(why: readonly Refusal[]): Extract<TagActionResult, { ok: false }> {
  const { error } = refusedTables(why)
  const missing = error === 'forbidden' && !why.includes('own_sign_in_required')
  return { ok: false, error: missing ? 'permission_denied' : error }
}
