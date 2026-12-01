// The song queue file's job (#525): every write that moves the room's queue queues
// `publish-song-queue` in its own transaction (`queueJobs`, the outbox pattern of #592), so the
// file the whole room reads is rewritten whenever the queue moved, and never for a write that was
// refused. The job is merged per venue (`SONG_QUEUE_MERGE_SECONDS`) and the worker puts the file
// only when its bytes differ, so a mark that changes nothing a guest can see costs one read.
import { JOB_NAMES, type TenantId, type VenueId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'

import { enqueueJobIn } from '../jobs'

/** What the job needs: the venue, inside the organisation the caller already checked it against. */
export interface SongQueueFileScope {
  readonly tenantId: string
  readonly venueId: string
}

/**
 * Queues the venue's song queue file on `queue`, the accepted write's own transaction. Both ids
 * were checked against the asking guest's venue or the signed-in person's organisation before the
 * command ran.
 */
export async function queueSongQueueFileIn(
  queue: QueueExecutor,
  scope: SongQueueFileScope,
  enqueueIn: typeof enqueueJobIn = enqueueJobIn,
): Promise<void> {
  await enqueueIn(queue, JOB_NAMES.publishSongQueue, {
    tenantId: scope.tenantId as TenantId,
    venueId: scope.venueId as VenueId,
  })
}
