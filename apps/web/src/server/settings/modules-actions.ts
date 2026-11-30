'use server'

// Venue › Settings › Modules (D155, #461): one module switched on or off. The action checks who is
// asking (`requireTenant`: the organisation is the person's, never the request's), that they are
// its owner (`canSwitchModules`) on their own sign-in (not a shared device), checks its input with
// Zod, and writes through core/apply (rule 1): `setModules`, which refuses what would leave a
// guest's service or a booking behind and answers in the codes the card words.
import { idSchema, type VenueModules } from '@restro/core'
import { ModulesError, readModulesView, setModules } from '@restro/core/apply'
import { z } from 'zod'

import { getPool } from '@/server/db'
import { logError } from '@/server/log'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { canSwitchModules } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { onSharedDevice } from '@/server/staff/shared-device'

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
        | 'failed'
        | 'venue_missing'
        | 'guest_features_on'
        | 'bookings_to_come'
        | 'no_bill'
    }

/** Switches one module of the venue on or off, leaving the others as they are. */
export async function switchModuleAction(input: unknown): Promise<SwitchModuleResult> {
  const parsed = SwitchInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { venueId, module, on } = parsed.data
  try {
    const { organization, sessionId } = await requireTenant()
    if (!canSwitchModules(organization.role)) return { ok: false, error: 'forbidden' }
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) {
      return { ok: false, error: 'forbidden' }
    }
    const view = await readModulesView(getPool(), organization.id, venueId)
    if (view === null) return { ok: false, error: 'venue_missing' }
    const modules = await setModules(getPool(), organization.id, {
      venueId,
      modules: { ...view.modules, [module]: on },
    })
    revalidateVenueScreens(venueId)
    return { ok: true, modules }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (error instanceof ModulesError) {
      switch (error.code) {
        case 'guest_features_on':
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
