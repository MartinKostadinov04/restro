'use server'

// The composer's "Guest features" writes (brief SH-05b, D71). Like the appearance action: each
// checks who is asking (`requireTenant`: the organisation is the person's, never the request's),
// that their role may change the venue (owners and admins, `canManageIntegration`), checks its
// input with Zod, and writes through core/apply (rule 1): the switches go through
// `setGuestFeatures`. The change reaches guests with the next publish.
import { GuestFeaturesSchema, idSchema } from '@restro/core'
import { GuestFeaturesError, setGuestFeatures } from '@restro/core/apply'
import { z } from 'zod'
import { getPool } from '@/server/db'
import { logError } from '@/server/log'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { canManageIntegration } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { onSharedDevice } from '@/server/staff/shared-device'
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

/** Saves the venue's guest services: the switches and the request kinds. */
export async function saveGuestFeaturesAction(input: unknown) {
  const parsed = SaveFeaturesInput.safeParse(input)
  if (!parsed.success) return INVALID
  try {
    const { organization, user, sessionId } = await requireTenant()
    if (!canManageIntegration(organization.role)) return FORBIDDEN
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) return FORBIDDEN
    const { trace } = await personRecord({ tenantId: organization.id, userId: user.id, sessionId })
    await setGuestFeatures(
      getPool(),
      organization.id,
      {
        venueId: parsed.data.venueId,
        features: parsed.data.features,
      },
      trace,
    )
    revalidateVenueScreens(parsed.data.venueId)
    return { ok: true } as const
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (error instanceof GuestFeaturesError) {
      if (error.code === 'privacy_missing') return PRIVACY_MISSING
      if (error.code === 'ordering_off') return ORDERING_OFF
      return INVALID
    }
    logError('guest_features_action_failed', error)
    return FAILED
  }
}
