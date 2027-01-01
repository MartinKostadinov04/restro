'use server'

// The composer's payment-mode write for a selection of items (#218; D113, D122 §5): the selection
// bar's "Payment mode…". Made with `action()`: it asks for `menu.item_pay_rule` at the venue,
// checks that the venue is
// theirs and hands it to core's `setItemPaymentMode`,
// one atomic change set for `apply()` (rule 1). Then it revalidates the venue page.

import { idSchema, PAYMENT_MODES } from '@restro/core'
import { ApplyError, itemsOfVenue, PaymentModeError, setItemPaymentMode } from '@restro/core/apply'
import { z } from 'zod'
import { action } from '@/server/action'
import { readItemPayFirstDefault } from '@/server/composer/pay-first'
import { getPool } from '@/server/db'
import { logError } from '@/server/log'
import { menuAuthorityOf, refusedPermission } from '@/server/menu-authority'
import { personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getVenue } from '@/server/venues'

import { type ActionResult, refused } from './action-result'

const SetItemPaymentModeInput = z.strictObject({
  venueId: idSchema('vn'),
  itemIds: z.array(idSchema('nd')).min(1).max(1000),
  /** `null` = same as the venue. */
  mode: z.enum(PAYMENT_MODES).nullable(),
})

/** Sets the payment mode of a selection of items, or takes it away: every item changes, or none. */
export const setItemPaymentModeAction = action(
  {
    permission: 'menu.item_pay_rule',
    input: SetItemPaymentModeInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_payment_mode_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { organization, user, sessionId } = person
    const { venueId, itemIds, mode } = input
    const venue = await getVenue(organization.id, venueId)
    if (!venue) return { ok: false, error: 'not_found' }
    // Only this venue's items (RR-72): an unplaced item of another venue is refused too (S24).
    const ours = await itemsOfVenue(getPool(), organization.id, venue.id, itemIds)
    if (itemIds.some((itemId) => !ours.has(itemId))) return { ok: false, error: 'not_found' }
    // Where pay first can't take effect the row isn't on the screen: refuse a request that made it up.
    if ((await readItemPayFirstDefault(getPool(), organization.id, venue)) === null) {
      return { ok: false, error: 'invalid' }
    }
    const signIn = { tenantId: organization.id, userId: user.id, sessionId, venueId: venue.id }
    const { actor } = await personRecord(signIn)
    try {
      await setItemPaymentMode(
        getPool(),
        organization.id,
        { venueId: venue.id, itemIds, mode, actor },
        await menuAuthorityOf(signIn),
      )
    } catch (error) {
      if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
      if (error instanceof ApplyError && error.code === 'change_set_rejected') {
        const codes = error.rejected.map((rejection) => rejection.code).join(',')
        logError('composer_payment_mode_rejected', new Error(`rejected: ${codes}`))
        return { ok: false, error: 'rejected' }
      }
      if (error instanceof PaymentModeError) {
        return { ok: false, error: error.code === 'unknown_item' ? 'not_found' : 'invalid' }
      }
      if (error instanceof ApplyError) return { ok: false, error: 'invalid' }
      throw error
    }
    revalidateVenueScreens(venue.id)
    return { ok: true }
  },
)
