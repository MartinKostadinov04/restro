// Which keys a settings screen draws a control for (D212): those the person's roles hold, as they
// signed in. A sign-in that is only too old keeps the control: the action asks the password again.
// On a shared tablet these keys need a sign-in of one's own, so none of them is shown. Hiding is a
// convenience: every action asks again.
import type { PermissionKey, Where } from '@restro/core'
import { readStanding, type Standing } from '@restro/core/service'
import { cache } from 'react'

import { getPool } from '../db'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'

const standingToShow = cache(async (): Promise<Standing> => {
  const { organization, user, sessionId, facts } = await requireTenant()
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const actor = await signedInActor(signIn)
  return readStanding(getPool(), { tenantId: organization.id, actor, facts })
})

async function shownAt<K extends PermissionKey>(
  keys: readonly K[],
  venueId: string | null,
): Promise<K[]> {
  const { access, whyNot } = await standingToShow()
  const where = { venueId } as Where<PermissionKey>
  return keys.filter((key) => {
    if (access.holds(key as PermissionKey, where)) return true
    const why = whyNot(key as PermissionKey, where)
    return why.length > 0 && why.every((one) => one === 'sign_in_again')
  })
}

/** The keys of one venue to draw controls for. */
export function venueKeysShown<K extends PermissionKey>(
  venueId: string,
  keys: readonly K[],
): Promise<K[]> {
  return shownAt(keys, venueId)
}

/** The keys of the organisation to draw controls for. */
export function organizationKeysShown<K extends PermissionKey>(keys: readonly K[]): Promise<K[]> {
  return shownAt(keys, null)
}
