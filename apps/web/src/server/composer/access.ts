// What the Studio's reads ask before they answer: that the signed-in person may see this venue's
// menu, and may fill it in from a file. Each answer is a proof for that one venue, which the reads
// themselves need (`listMenus`, `listTags`, `listEnrichmentRuns`), so a screen that skips the
// question does not compile. The writes ask again, inside their own transaction
// (`../menu-authority`).
import type { Can } from '@restro/core'
import { readStanding } from '@restro/core/service'
import { notFound } from 'next/navigation'
import { cache } from 'react'

import { getPool } from '../db'
import type { SignInAt } from '../menu-authority'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'

/** What a person may read of a venue's menu; null for what they may not. */
export interface MenuReads {
  readonly see: Can<'menu.see'> | null
  readonly fill: Can<'menu.fill_from_file'> | null
}

/** Asks both in one read of the person's roles. */
export async function menuReadsOf(signIn: SignInAt): Promise<MenuReads> {
  const { tenantId, venueId } = signIn
  const [actor, facts] = await Promise.all([signedInActor(signIn), factsOfSignIn(signIn)])
  const { access } = await readStanding(getPool(), { tenantId, actor, facts })
  return {
    see: access.check('menu.see', { venueId }),
    fill: access.check('menu.fill_from_file', { venueId }),
  }
}

/**
 * The proof the parts of one page share, or the page's 404. Read once per request (React's
 * `cache`), so every part holds the same proof and what they cache by it is read once too. Server
 * components only; the page itself is already guarded (`venuePageGuard`).
 */
export const menuToShow = cache(async (venueId: string): Promise<Can<'menu.see'>> => {
  const { organization, user, sessionId, facts } = await requireTenant()
  const { see } = await menuReadsOf({
    tenantId: organization.id,
    userId: user.id,
    sessionId,
    facts,
    venueId,
  })
  return see ?? notFound()
})
