'use server'

// Venue › Settings › Modules (D155, #461; D210, #1026). Two actions, and who may ask each:
//   - `switchModuleAction` switches one module on or off: the organisation's owner, and Restro's
//     team, which carries the owner's role in the organisation it entered (`canSwitchModules`).
//   - `openModuleAction` gives the venue access to one module, or removes it: Restro's team only.
//     It names `restro.module_open`, which no role of an organisation holds: it is read from the
//     team's grant, never on a shared device.
// Both check their input with Zod, take the organisation from the session and never from the
// request (`requireTenant`), refuse a shared device, and want a sign-in made in the last 15 minutes
// (D122 §7: `sign_in_again` otherwise). They write through core/apply (rule 1), whose writers merge
// the one module under the venue's lock and answer in the codes the card words.
import { idSchema, VENUE_MODULES, type VenueModules } from '@restro/core'
import { ModulesError, setModules, setOpenedModules } from '@restro/core/apply'
import { z } from 'zod'

import { action, type Refusal } from '@/server/action'
import { getPool } from '@/server/db'
import { signInTooOld } from '@/server/fresh-sign-in'
import { logError } from '@/server/log'
import { placeAuthorityOf, refusedPermission } from '@/server/menu-authority'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { canSwitchModules } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { onSharedDevice } from '@/server/staff/shared-device'
import { personRecord } from '../restro-record'

import { queueIndexForModules } from './modules-index'
import { songQueueFileOwed } from './songs-file'

const SwitchInput = z.strictObject({
  venueId: idSchema('vn'),
  module: z.enum(VENUE_MODULES),
  on: z.boolean(),
})

const OpenInput = z.strictObject({
  venueId: idSchema('vn'),
  module: z.enum(VENUE_MODULES),
  opened: z.boolean(),
})

/** Why one of the two actions changed nothing. */
export type ModuleActionError =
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
  | 'module_not_opened'
  | 'module_on'

interface Refused {
  readonly ok: false
  readonly error: ModuleActionError
}

/** What the card's switch answers: the modules now, or why nothing changed. */
export type SwitchModuleResult = { readonly ok: true; readonly modules: VenueModules } | Refused

/** What the card's access button answers: the access now, or why nothing changed. */
export type OpenModuleResult = { readonly ok: true; readonly opened: VenueModules } | Refused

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
    const signIn = { tenantId: organization.id, userId: user.id, sessionId }
    const { trace } = await personRecord(signIn)
    const submitted = { [module]: on }
    const modules = await setModules(
      getPool(),
      await placeAuthorityOf({ ...signIn, venueId, signedInAt }),
      { venueId, modules: submitted },
      trace,
      songQueueFileOwed({ tenantId: organization.id, venueId }, submitted),
    )
    // Two files guests read follow song_requests, and no other module. The venue's song queue may
    // hold guests' names, so its job was saved with the switch or neither was. The organisation
    // index (#728) is only late when it cannot be queued: the answer does not change.
    await queueIndexForModules(organization.id, submitted)
    revalidateVenueScreens(venueId)
    return { ok: true, modules }
  } catch (error) {
    return refusalOf(error)
  }
}

function openRefused(why: readonly Refusal[]): Refused {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return { ok: false, error: 'invalid' }
  // Whoever is not of the team hears only that, whatever else stands in the way.
  if (why.includes('not_allowed') || why.includes('own_sign_in_required')) {
    return { ok: false, error: 'forbidden' }
  }
  if (why.includes('sign_in_again')) return { ok: false, error: 'sign_in_again' }
  if (why.includes('venue_missing')) return { ok: false, error: 'venue_missing' }
  return { ok: false, error: 'forbidden' }
}

/**
 * Gives the venue access to one module, or removes it, leaving the others and every switch as they
 * are. Nothing a guest reads carries the access, so no file is written again.
 */
export const openModuleAction = action(
  {
    permission: 'restro.module_open',
    input: OpenInput,
    venue: (input) => input.venueId,
    refused: openRefused,
    event: 'modules_action_failed',
  },
  async ({
    input: { venueId, module, opened },
    person: { organization, user, sessionId, signedInAt },
  }): Promise<OpenModuleResult> => {
    try {
      const signIn = { tenantId: organization.id, userId: user.id, sessionId }
      const { trace } = await personRecord(signIn)
      const now = await setOpenedModules(
        getPool(),
        await placeAuthorityOf({ ...signIn, venueId, signedInAt }),
        { venueId, opened: { [module]: opened } },
        trace,
      )
      revalidateVenueScreens(venueId)
      return { ok: true, opened: now }
    } catch (error) {
      return refusalOf(error)
    }
  },
)

/** The code for what an action threw; redirect() and notFound() are control flow and go on. */
function refusalOf(error: unknown): Refused {
  if (error instanceof Error && 'digest' in error) throw error
  if (error instanceof ModulesError) {
    switch (error.code) {
      case 'guest_features_on':
      case 'tables_open':
      case 'booking_page_on':
      case 'bookings_to_come':
      case 'no_bill':
      case 'module_not_opened':
      case 'module_on':
        return { ok: false, error: error.code }
      case 'venue_not_found':
      case 'venue_archived':
        return { ok: false, error: 'venue_missing' }
      case 'invalid_input':
        return { ok: false, error: 'invalid' }
    }
  }
  if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
  logError('modules_action_failed', error)
  return { ok: false, error: 'failed' }
}
