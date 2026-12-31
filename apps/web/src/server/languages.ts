// What the Menu languages card of a venue's settings shows (D218): every language of its menus, and
// whether this person may change them. The action asks for the same right again on every change.
import { type VenueLanguages, venueLanguages } from '@restro/core'
import { readLanguageList } from '@restro/core/apply'
import { readStanding } from '@restro/core/service'
import type { Venue } from '@restro/db'

import type { LanguageRow } from '@/components/admin/languages-card'
import { readNameFallbackNodeIds } from '@/connectors/sync-reads'

import { getPool } from './db'
import { requireTenant } from './session'
import { signedInActor } from './staff/acting'

const rowsOf = (
  { listed, main, shown, fromTill }: VenueLanguages,
  missing: Readonly<Partial<Record<LanguageRow['locale'], number>>>,
): readonly LanguageRow[] =>
  listed.map((locale) => ({
    locale,
    main: locale === main,
    shown: shown.includes(locale),
    fromTill: fromTill.includes(locale),
    missing: missing[locale] ?? null,
  }))

/** The card's rows, the main language first, and whether the signed-in person may change them. */
export async function readLanguagesCard(
  venue: Venue,
): Promise<{ rows: readonly LanguageRow[]; canChange: boolean }> {
  const { organization, user, sessionId, signedInAt } = await requireTenant()
  const tenantId = organization.id
  const actor = await signedInActor({ tenantId, userId: user.id, sessionId })
  const { access } = await readStanding(getPool(), { tenantId, actor, signedInAt })
  const can = access.check('venue.features', { venueId: venue.id })
  if (can === null) {
    // What is missing is only asked of the menus for those who can do something about it here.
    return { rows: rowsOf(venueLanguages(venue), {}), canChange: false }
  }
  const { languages, missing } = await readLanguageList(getPool(), can, {
    tillOwnNames: readNameFallbackNodeIds,
  })
  return { rows: rowsOf(languages, missing), canChange: true }
}
