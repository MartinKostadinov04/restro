// What the reads about publishing ask before they answer (D212): that the signed-in person may see
// this venue's versions, and that they may see how its menus stand. The second is also Reservations'
// (the publish header is drawn there), so whoever opens that screen holds it without the first. Each
// answer is a proof for that one venue, which the reads themselves need, so a header, a settings
// card or a refresh that skips the question does not compile. The writes ask again, inside their
// own transaction (`../menu-authority`).
import type { Can } from '@restro/core'
import type { PublishStateProof } from '@restro/core/apply'
import { readStanding } from '@restro/core/service'
import { cache } from 'react'

import { standingToShow } from '../composer/access'
import { getPool } from '../db'
import { heldAt } from '../held-keys'
import type { SignInAt } from '../menu-authority'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'

/** What a person may read of a venue's publishing; null for what they may not. */
export interface PublishReads {
  /** The versions and their history, and what a return or a held publish is about. */
  readonly see: Can<'publish.see'> | null
  /** How the menus stand and how a publish is getting on. */
  readonly state: PublishStateProof | null
}

/** Asks both in one read of the person's roles. */
export async function publishReadsOf(signIn: SignInAt): Promise<PublishReads> {
  const { tenantId, venueId } = signIn
  const [actor, facts] = await Promise.all([signedInActor(signIn), factsOfSignIn(signIn)])
  const { access } = await readStanding(getPool(), { tenantId, actor, facts })
  const see = access.check('publish.see', { venueId })
  return { see, state: see ?? access.check('bookings.see', { venueId }) }
}

// Read once per request (React's `cache`), so every part of a page holds the same proof and what
// they cache by it is read once too. Server components only; the page is already guarded.
const pageReads = cache(async (venueId: string): Promise<PublishReads> => {
  const { organization, user, sessionId, facts } = await requireTenant()
  return publishReadsOf({
    tenantId: organization.id,
    userId: user.id,
    sessionId,
    facts,
    venueId,
  })
})

/**
 * The proof the publish header and its warnings share; null where the person may not see how the
 * menus stand, and they leave themselves out: the screen under them is still theirs.
 */
export async function publishStateToShow(venueId: string): Promise<PublishStateProof | null> {
  return (await pageReads(venueId)).state
}

/**
 * The proof of a card that shows a venue's versions; null where the person may not see them, and
 * the card leaves itself out: the screen around it is still theirs.
 */
export async function versionsToShow(venueId: string): Promise<Can<'publish.see'> | null> {
  return (await pageReads(venueId)).see
}

/** What publishing's buttons ask; `venue.offline` is the "…" menu's Unpublish. */
const PUBLISH_KEYS = [
  'publish.now',
  'publish.held',
  'publish.back',
  'publish.auto',
  'venue.offline',
] as const

/** The keys out of those the person holds at the venue. Server components only. */
export const publishKeysToShow = cache(async (venueId: string) =>
  heldAt(await standingToShow(), venueId, PUBLISH_KEYS),
)
