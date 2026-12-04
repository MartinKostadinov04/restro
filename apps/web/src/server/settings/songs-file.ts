// The song queue file's job from the venue's song settings (#529): a save that changes what the
// room reads (the switch that takes requests, the switch that shows guests' names, the free
// requests that have no place, the size of the DJ's set) queues `publish-song-queue` in its own
// transaction (`queueJobs`, the outbox pattern of #592), so the file is rewritten as part of the
// save and never on some later tick. A venue that turns names off must not leave guests' names on
// a public address after withdrawing its half of D171's double opt-in. The job is the file's only
// writer (rule 1, D122 §9): nothing here writes it or touches the publish store.
//
// The same save also queues `publish-organization-index` (#728): the index tells the guest's entry
// point whether the venue offers song requests, and that fact is the module switch AND
// `requestsOn`, so turning `requestsOn` on or off must republish it. Every save queues it rather
// than detecting a change: the publish is idempotent and merged per organisation, and a change
// check here would be a second mechanism with a missed edge.
import { JOB_NAMES, type TenantId } from '@restro/core'
import type { ServiceOptions } from '@restro/core/service'

import { enqueueJobIn } from '../jobs'
import { queueSongQueueFileIn, type SongQueueFileScope } from '../songs/queue-file'

/** The service options that queue the venue's song queue file with an accepted settings change. */
export function queueSongSettingsFile(scope: SongQueueFileScope): ServiceOptions {
  return {
    queueJobs: async (_result, queue) => {
      await queueSongQueueFileIn(queue, scope)
      await enqueueJobIn(queue, JOB_NAMES.publishOrganizationIndex, {
        tenantId: scope.tenantId as TenantId,
      })
    },
  }
}
