'use server'

// The composer's sold-out writes (brief S3-08, D46). A thin server action over
// `server/sold-out/service.ts`, made with `action()`: it asks for `menu.item_sold_out` at the venue,
// checks that the venue is theirs and calls the
// Studio's mark (`server/sold-out/studio.ts`), which writes the tap's one Log entry through
// applyService, then the change through apply() (rule 1), and queues the job that remakes
// `live.json`.
// Then it revalidates the venue page so the client gets the fresh view in the same round trip.
// There is no input that means "on sale": `soldOut: false` only removes OUR mark (rule 5).
import { idSchema } from '@restro/core'
import { itemsOfVenue } from '@restro/core/apply'
import { z } from 'zod'
import { action } from '@/server/action'
import { getPool } from '@/server/db'
import { enqueueJob } from '@/server/jobs'
import { personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { markSoldOutInStudio } from '@/server/sold-out/studio'
import { marksSoldOutInStudio, venuePersonOf } from '@/server/venue-viewer'
import { getVenue } from '@/server/venues'

import { type ActionResult, refused } from './action-result'

const SetSoldOutInput = z.strictObject({
  venueId: idSchema('vn'),
  itemIds: z.array(idSchema('nd')).min(1).max(200),
  soldOut: z.boolean(),
})

/**
 * Marks items sold out tonight, or takes the mark off again: whoever holds the permission and opens
 * the venue's Studio, which a shared tablet never does.
 */
export const setItemsSoldOutAction = action(
  {
    permission: 'menu.item_sold_out',
    input: SetSoldOutInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_sold_out_failed',
  },
  async ({ input, person }): Promise<ActionResult> => {
    const { organization, user, sessionId } = person
    const { venueId, itemIds, soldOut } = input
    const venue = await getVenue(organization.id, venueId)
    if (!venue) return { ok: false, error: 'not_found' }
    if (!(await marksSoldOutInStudio(venuePersonOf(person), venue))) {
      return { ok: false, error: 'not_allowed' }
    }
    // The tenant's rows are all the database hides: another venue's item is refused here (RR-72).
    const ours = await itemsOfVenue(getPool(), organization.id, venue.id, itemIds)
    if (itemIds.some((id) => !ours.has(id))) return { ok: false, error: 'not_found' }
    const { actor } = await personRecord({ tenantId: organization.id, userId: user.id, sessionId })
    const result = await markSoldOutInStudio(
      {
        pool: getPool(),
        tenantId: organization.id,
        venueId,
        userId: user.id,
        account: actor,
        sessionId,
        canMark: true,
      },
      { enqueue: enqueueJob },
      { itemIds, soldOut },
    )
    if (!result.ok) return result
    revalidateVenueScreens(venue.id)
    return result.liveQueued ? { ok: true } : { ok: true, warning: 'live_not_queued' }
  },
)
