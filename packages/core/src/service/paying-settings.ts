// The owner's paying choices on the service write path (#116; D127, #104, #198): the smallest card
// payment and the venue's legal details, each a settings change that needs `settings.connect_payments`
// and a sign-in of the last 15 minutes (D125 2.2). It merges into the venue's settings under the
// venue's row lock (core/apply's `patchPayingSettingsIn`) and is one `settings.changed` `record` Log
// entry naming the keys that changed, never their values (a legal name or a link is the venue's).
// The provider's smallest charge comes from the web app's server action, which knows the venue's
// provider; the browser never names it.

import { paymentAccounts, venues } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { PayingSettingsError, patchPayingSettingsIn, payingKeysOf } from '../apply/paying-settings'
import { LegalDetailsSchema, readLegalDetails } from '../legal-details'
import { readOrderingSettings } from '../ordering-settings'
import { MIN_CARD_MAX_MINOR } from '../paying-settings'
import { readGuestFeatures } from '../theme'
import type { ServiceTx } from './definition'
import { proofsOf } from './proofs'
import { accepted, refused, type ServiceResult } from './results'

/** `settings.paying_set`'s payload: the keys to change; a key left out stays. */
export const SetPayingSchema = z.strictObject({
  type: z.literal('settings.paying_set'),
  changes: z.strictObject({
    minCardMinor: z.number().int().positive().max(MIN_CARD_MAX_MINOR).nullable().optional(),
    legalDetails: LegalDetailsSchema.nullable().optional(),
  }),
  /** The provider's smallest card payment for the venue's currency, minor units. */
  providerMinMinor: z.number().int().nonnegative(),
})

/** `settings.paying_set`. */
export async function setPayingChoices(
  stx: ServiceTx,
  command: z.infer<typeof SetPayingSchema>,
): Promise<ServiceResult> {
  // Clearing the legal details would turn card payments off with no signal to the staff (#198):
  // the owner disconnects the account first, or replaces the details.
  if (command.changes.legalDetails === null) {
    const [venue] = await stx.tx
      .select({ settings: venues.settings })
      .from(venues)
      .where(eq(venues.id, stx.venueId))
    const [connected] = await stx.tx
      .select({ venueId: paymentAccounts.venueId })
      .from(paymentAccounts)
      .where(and(eq(paymentAccounts.venueId, stx.venueId), eq(paymentAccounts.state, 'connected')))
      .for('share')
    if (connected !== undefined && readLegalDetails(venue?.settings ?? {}) !== null) {
      return refused(null, 'invalid_settings', {
        problem:
          'the legal details cannot be cleared while the venue has a connected payment account',
      })
    }
    // Ordering and the location check are turned on only with a privacy link (#288, RR-O15,
    // RR-O44); clearing the details afterwards would leave guests asked to consent with none. The
    // owner turns both off first, or replaces the details.
    const settings = venue?.settings ?? {}
    if (
      readLegalDetails(settings) !== null &&
      (readGuestFeatures(settings).ordering || readOrderingSettings(settings).locationCheck)
    ) {
      return refused(null, 'invalid_settings', {
        problem: 'the legal details cannot be cleared while ordering or the location check is on',
      })
    }
  }
  try {
    const done = await patchPayingSettingsIn(
      stx.tx,
      proofsOf(stx, payingKeysOf(command.changes), 'account.minimum'),
      stx.venueId,
      command.changes,
      command.providerMinMinor,
    )
    if (done.changed.length > 0) {
      await stx.log({
        kind: 'settings.changed',
        reason: 'paying',
        details: { keys: done.changed.join(',') },
      })
    }
    return accepted(null, { details: { changed: done.changed.length > 0 } })
  } catch (error) {
    if (error instanceof PayingSettingsError && error.code === 'invalid_input') {
      return refused(null, 'invalid_settings', { problem: error.message.slice(0, 200) })
    }
    throw error
  }
}
