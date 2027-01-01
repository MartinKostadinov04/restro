// setGuestFeatures(): the writer for the guest services a venue switches on (D71, brief SH-01 §9),
// `venues.settings.guest_features` = {filters, call_waiter: {enabled, kinds}, bill, ordering, pay}.
// Rule 1 keeps every write of the venue's data in core/apply; the composer's "Guest features"
// panel (SH-05b) calls this and nothing else. A switch here only says what the venue wants: a
// guest sees a service only when the platform supports it, the channel is interactive and a table
// is confirmed too (D71, the shell's R15). The change reaches guests with the next publish. Whoever
// calls it proves `venue.features` at this venue.

import { isDeepStrictEqual } from 'node:util'

import { type DbPool, venues } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { eq } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority } from '../access'
import { idSchema } from '../ids'
import { hasPrivacyNotice } from '../legal-details'
import { readModules } from '../modules'
import {
  canonicalFeatures,
  type GuestFeatures,
  GuestFeaturesSchema,
  readGuestFeatures,
} from '../theme'
import type { ChangeTrace } from './change-trace'
import { requireAt } from './place-check'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why `setGuestFeatures` refused. */
export type GuestFeaturesErrorCode =
  /** The input does not pass its checks; nothing was written. */
  | 'invalid_input'
  /** The tenant has no such venue. */
  | 'venue_not_found'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /**
   * Ordering was being turned on while the venue has no privacy notice link on file (RR-O44):
   * nothing was written. Ordering already on stays on.
   */
  | 'privacy_missing'
  /**
   * Ordering, the bill, paying or a waiter call was being offered while the venue's Ordering module
   * is off (D155, #461): switch the module on first. Nothing was written.
   */
  | 'ordering_off'

/** Thrown by `setGuestFeatures`. */
export class GuestFeaturesError extends Error {
  override name = 'GuestFeaturesError'
  readonly code: GuestFeaturesErrorCode

  constructor(code: GuestFeaturesErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const InputSchema = z.strictObject({
  venueId: idSchema('vn'),
  /** The services to save, or null to go back to the defaults (filters on, the rest off). */
  features: GuestFeaturesSchema.nullable(),
})

/** What `setGuestFeatures` needs. */
export type SetGuestFeaturesInput = z.input<typeof InputSchema>

/**
 * Saves the venue's guest services (or removes them with `features: null`) and returns what now
 * applies (the defaults after a removal). The request kinds are stored in the vocabulary's order.
 * Other keys of `venues.settings` are left alone. Idempotent.
 */
export async function setGuestFeatures(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: SetGuestFeaturesInput,
  trace?: ChangeTrace,
): Promise<GuestFeatures> {
  const parsed = InputSchema.safeParse(input)
  if (!parsed.success) throw new GuestFeaturesError('invalid_input', z.prettifyError(parsed.error))
  const { venueId } = parsed.data
  const features = parsed.data.features === null ? null : canonicalFeatures(parsed.data.features)

  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, venueId, 'update')
    if (locked.refused !== null) {
      throw new GuestFeaturesError(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
        venueRefusalText(venueId, locked.refused),
      )
    }
    await requireAt(tx, authority, 'venue.features', venueId)
    const previous = readGuestFeatures(locked.venue.settings)
    if (
      features !== null &&
      offersOrderingService(features) &&
      !readModules(locked.venue.settings).ordering
    ) {
      throw new GuestFeaturesError(
        'ordering_off',
        'the venue ordering module is off: switch it on before offering its services',
      )
    }
    if (features?.ordering && !previous.ordering && !hasPrivacyNotice(locked.venue.settings)) {
      throw new GuestFeaturesError(
        'privacy_missing',
        'ordering needs the venue privacy notice link first',
      )
    }
    const { guest_features: _previous, ...others } = locked.venue.settings
    const settings = features === null ? others : { ...others, guest_features: features }
    await tx.update(venues).set({ settings }).where(eq(venues.id, venueId))
    if (!isDeepStrictEqual(settings, locked.venue.settings)) {
      await trace?.(tx, { venueId, what: 'features' })
    }
    return readGuestFeatures(settings)
  })
}

/** A service of the Ordering module (D155): everything a guest is offered but the menu's filters. */
function offersOrderingService(features: GuestFeatures): boolean {
  return features.ordering || features.bill || features.pay || features.call_waiter.enabled
}
