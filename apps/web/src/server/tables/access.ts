// What the Table manager's reads ask before they answer (D212): that the signed-in person may open
// Tables at this venue, and may open its codes. Each answer is a proof for that one venue, which the
// reads themselves need, so a screen, a download or a refresh that skips the question does not
// compile. The writes ask again, inside their own transaction (`placeAuthorityOf`).
import type { Can } from '@restro/core'
import { readStanding } from '@restro/core/service'

import { getPool } from '../db'
import type { SignInAt } from '../menu-authority'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'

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
