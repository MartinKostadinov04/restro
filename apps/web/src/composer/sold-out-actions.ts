'use server'

// The composer's sold-out writes (brief S3-08, D46). A thin server action over
// `server/sold-out/service.ts`, in the shape of ./tag-actions.ts: it checks who is asking
// (`requireTenant`: the tenant is the person's organisation, never the request's), that the venue
// is theirs and that they may mark items sold out here, parses its input with Zod and calls the
// Studio's mark (`server/sold-out/studio.ts`), which writes the tap's one Log entry through
// applyService, then the change through apply() (rule 1), and queues the job that remakes
// `live.json`.
// Then it revalidates the venue page so the client gets the fresh view in the same round trip.
// There is no input that means "on sale": `soldOut: false` only removes OUR mark (rule 5).
import { idSchema } from '@restro/core'
import { itemsOfVenue } from '@restro/core/apply'
import { z } from 'zod'
import { getPool } from '@/server/db'
import { enqueueJob } from '@/server/jobs'
import { logError } from '@/server/log'
import { personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { requireTenant } from '@/server/session'
import { markSoldOutInStudio } from '@/server/sold-out/studio'
import { onSharedDevice } from '@/server/staff/shared-device'
import { marksSoldOutInStudio, venuePersonOf } from '@/server/venue-viewer'
import { getVenue } from '@/server/venues'

import type { ActionResult } from './action-result'

const SetSoldOutInput = z.strictObject({
  venueId: idSchema('vn'),
  itemIds: z.array(idSchema('nd')).min(1).max(200),
  soldOut: z.boolean(),
})

/** Marks items sold out tonight, or takes the mark off again (`marksSoldOutInStudio`). */
export async function setItemsSoldOutAction(input: unknown): Promise<ActionResult> {
  const parsed = SetSoldOutInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const { venueId, itemIds, soldOut } = parsed.data
  try {
    const tenant = await requireTenant()
    const { organization, user, sessionId } = tenant
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) {
      return { ok: false, error: 'not_allowed' }
    }
    const venue = await getVenue(organization.id, venueId)
    if (!venue) return { ok: false, error: 'not_found' }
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
        canMark: await marksSoldOutInStudio(venuePersonOf(tenant), venue),
      },
      { enqueue: enqueueJob },
      { itemIds, soldOut },
    )
    if (!result.ok) return result
    revalidateVenueScreens(venue.id)
    return result.liveQueued ? { ok: true } : { ok: true, warning: 'live_not_queued' }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('composer_sold_out_failed', error)
    return { ok: false, error: 'failed' }
  }
}
