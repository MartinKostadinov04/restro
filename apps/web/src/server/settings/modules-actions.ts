'use server'

// Venue › Settings › Modules (D155, #461): one module switched on or off. The action checks who is
// asking (`requireTenant`: the organisation is the person's, never the request's), that they are
// its owner (`canSwitchModules`) on their own sign-in (not a shared device) made in the last 15
// minutes (D122 §7: `sign_in_again` otherwise), checks its input with Zod, and writes through
// core/apply (rule 1): `setModules`, which merges the one module under the venue's lock, refuses
// what would leave a guest's service, the night's tables or a booking behind, and answers in the
// codes the card words.
import { idSchema, type VenueModules } from '@restro/core'
import { ModulesError, setModules } from '@restro/core/apply'
import { z } from 'zod'

import { getPool } from '@/server/db'
import { signInTooOld } from '@/server/fresh-sign-in'
import { logError } from '@/server/log'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { canSwitchModules } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { onSharedDevice } from '@/server/staff/shared-device'
import { personRecord } from '../restro-record'

import { queueIndexForModules } from './modules-index'

/** The modules the card switches: song requests are not built yet (T82). */
export type SwitchedModule = 'ordering' | 'reservations'

const SwitchInput = z.strictObject({
  venueId: idSchema('vn'),
  module: z.enum(['ordering', 'reservations']),
  on: z.boolean(),
})

/** What the card's switch answers: the modules now, or why nothing changed. */
export type SwitchModuleResult =
  | { readonly ok: true; readonly modules: VenueModules }
  | {
      readonly ok: false
      readonly error:
        | 'invalid'
        | 'forbidden'
        | 'sign_in_again'
        | 'failed'
        | 'venue_missing'
        | 'guest_features_on'
        | 'tables_open'
        | 'booking_page_on'
        | 'bookings_to_come'
        | 'no_bill'
    }

/** Switches one module of the venue on or off, leaving the others as they are. */
export async function switchModuleAction(input: unknown): Promise<SwitchModuleResult> {
  const parsed = SwitchInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { venueId, module, on } = parsed.data
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    if (!canSwitchModules(organization.role)) return { ok: false, error: 'forbidden' }
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) {
      return { ok: false, error: 'forbidden' }
    }
    if (signInTooOld(signedInAt)) return { ok: false, error: 'sign_in_again' }
    // Only the one module: the writer merges it with the row it locks, so two people switching
    // different modules at once both keep their change.
    const { trace } = await personRecord({ tenantId: organization.id, userId: user.id, sessionId })
    const submitted = { [module]: on }
    const modules = await setModules(
      getPool(),
      organization.id,
      { venueId, modules: submitted },
      trace,
    )
    // The organisation index carries song_requests and no other module (#728): a late file is
    // not a failed switch, so the answer does not change if it cannot be queued.
    await queueIndexForModules(organization.id, submitted)
    revalidateVenueScreens(venueId)
    return { ok: true, modules }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (error instanceof ModulesError) {
      switch (error.code) {
        case 'guest_features_on':
        case 'tables_open':
        case 'booking_page_on':
        case 'bookings_to_come':
        case 'no_bill':
          return { ok: false, error: error.code }
        case 'venue_not_found':
        case 'venue_archived':
          return { ok: false, error: 'venue_missing' }
        case 'invalid_input':
          return { ok: false, error: 'invalid' }
      }
    }
    logError('modules_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}
