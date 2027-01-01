// One write of a venue's own list (its tags, its attributes) for the person signed in: the venue
// has to be theirs, core asks for the permission inside its own transaction, and the screens that
// show the list are refreshed once something was written.
import type { Authority } from '@restro/core/apply'

import type { ActionResult } from '@/composer/action-result'
import type { Person } from '@/server/action'
import { placeAuthorityOf, refusedPermission } from '@/server/menu-authority'
import { type PersonRecord, personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getVenue } from '@/server/venues'

/** Runs one write for a venue of the signed-in person's organisation. */
export async function writeAtVenue(
  person: Person,
  venue: string,
  run: (
    context: PersonRecord & { authority: Authority<'edit'>; venueId: string },
  ) => Promise<ActionResult>,
): Promise<ActionResult> {
  const { organization, user, sessionId, signedInAt } = person
  const found = await getVenue(organization.id, venue)
  if (!found) return { ok: false, error: 'not_found' }
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const record = await personRecord(signIn)
  const authority = await placeAuthorityOf({ ...signIn, venueId: found.id, signedInAt })
  try {
    const result = await run({ ...record, authority, venueId: found.id })
    if (result.ok) revalidateVenueScreens(found.id)
    return result
  } catch (error) {
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    throw error
  }
}
