// The organisation index after a module switch (#728). The index (`o/<slug>.json`) carries
// `song_requests` per venue and no other module fact, so only a save that touches `song_requests`
// can change it; switching ordering or reservations cannot. When a later change puts another
// module's fact into the index, add it to `INDEX_MODULES` (the test in `modules-index.test.ts`
// is the one that fails for exactly that case). The other file a switch of song requests owes, the
// venue's song queue, is queued with the save itself (`songQueueFileOwed`, `songs-file.ts`).
//
// Like the organisation's rename (`organization-actions.ts`, step 4), this runs after the save is
// made: a job that cannot be queued is a late file, never a failed save, so it logs the failure
// and answers whether the job was queued.
import { JOB_NAMES, type TenantId, type VenueModules } from '@restro/core'

import { enqueueJob } from '../jobs'
import { logError } from '../log'

/** The modules whose switch the organisation index publishes. */
const INDEX_MODULES: readonly (keyof VenueModules)[] = ['song_requests']

/**
 * Queues `publish-organization-index` for the tenant when the submitted modules include one the
 * index carries. Every such save queues it, changed or not: the publish is idempotent. True when
 * nothing needed queuing or the job was queued.
 */
export async function queueIndexForModules(
  tenantId: string,
  submitted: Partial<VenueModules>,
  enqueue: typeof enqueueJob = enqueueJob,
): Promise<boolean> {
  if (!INDEX_MODULES.some((key) => key in submitted)) return true
  try {
    await enqueue(JOB_NAMES.publishOrganizationIndex, { tenantId: tenantId as TenantId })
    return true
  } catch (error) {
    logError('modules_index_not_queued', error)
    return false
  }
}
