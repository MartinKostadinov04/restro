'use server'

// The composer's "Guest features" writes (brief SH-05b, D71), for those who hold `venue.features`
// (owners and admins, in their own sign-in). It writes through core/apply (rule 1): the switches go
// through `setGuestFeatures`. The change reaches guests with the next publish.
import { GuestFeaturesSchema, idSchema } from '@restro/core'
import { GuestFeaturesError, setGuestFeatures } from '@restro/core/apply'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { getPool } from '@/server/db'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { placeAuthorityOf, refusedPermission } from '../menu-authority'
import { personRecord } from '../restro-record'

const venueId = idSchema('vn')

const SaveFeaturesInput = z.strictObject({
  venueId,
  features: GuestFeaturesSchema,
})

const FORBIDDEN = { ok: false, error: 'forbidden' } as const
const INVALID = { ok: false, error: 'invalid' } as const
const FAILED = { ok: false, error: 'failed' } as const
/** Ordering turns on only once the venue has a privacy notice link (RR-O44). */
const PRIVACY_MISSING = { ok: false, error: 'privacy_missing' } as const
/** A service of ordering turns on only while the venue has the Ordering module on (D155, #461). */
const ORDERING_OFF = { ok: false, error: 'ordering_off' } as const

/** A venue that isn't theirs is an input that doesn't fit, but only to somebody who holds the right. */
function refused(why: readonly Refusal[]) {
  if (why.includes('failed')) return FAILED
  if (why.every((reason) => reason === 'invalid' || reason === 'venue_missing')) return INVALID
  return FORBIDDEN
}

/** Saves the venue's guest services: the switches and the request kinds. */
export const saveGuestFeaturesAction = action(
  {
    permission: 'venue.features',
    input: SaveFeaturesInput,
    venue: (input) => input.venueId,
    refused,
    event: 'guest_features_action_failed',
  },
  async ({ input, person }) => {
    const signIn = {
      tenantId: person.organization.id,
      userId: person.user.id,
      sessionId: person.sessionId,
    }
    const { trace } = await personRecord(signIn)
    const authority = await placeAuthorityOf({
      ...signIn,
      venueId: input.venueId,
      signedInAt: person.signedInAt,
    })
    try {
      await setGuestFeatures(getPool(), authority, input, trace)
    } catch (error) {
      if (refusedPermission(error)) return FORBIDDEN
      if (!(error instanceof GuestFeaturesError)) throw error
      if (error.code === 'privacy_missing') return PRIVACY_MISSING
      if (error.code === 'ordering_off') return ORDERING_OFF
      return INVALID
    }
    revalidateVenueScreens(input.venueId)
    return { ok: true } as const
  },
)
