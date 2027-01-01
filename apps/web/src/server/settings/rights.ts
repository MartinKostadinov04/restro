// Which keys a settings screen draws a control for (D212): those the person's roles hold, as they
// signed in. A sign-in that is only too old keeps the control: the action asks the password again.
// On a shared tablet these keys need a sign-in of one's own, so none of them is shown. Hiding is a
// convenience: every action asks again.
import type { PermissionKey, VenueKey, Where } from '@restro/core'
import { cache } from 'react'

import { standingToShow } from '../composer/access'
import { heldAt } from '../held-keys'

const standing = cache(standingToShow)

/** The keys of one venue to draw controls for. */
export async function venueKeysShown<K extends VenueKey>(
  venueId: string,
  keys: readonly K[],
): Promise<K[]> {
  return heldAt(await standing(), venueId, keys)
}

/** The keys of the organisation to draw controls for. */
export async function organizationKeysShown<K extends PermissionKey>(
  keys: readonly K[],
): Promise<K[]> {
  const { whyNot } = await standing()
  const where = { venueId: null } as Where<PermissionKey>
  return keys.filter((key) =>
    whyNot(key as PermissionKey, where).every((why) => why === 'sign_in_again'),
  )
}
