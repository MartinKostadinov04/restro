// The web app's side of the song queue file (#525): a write that moved the queue queues
// `publish-song-queue` in its own transaction, for that venue and nothing else. The job's own
// payload rules (one per venue, merged, grouped) are `packages/core/src/jobs.test.ts`'s; what this
// test holds is that the web app asks for the right venue's file, with the queue it was given.
import { JOB_NAMES, newId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'
import type { Db } from 'pg-boss'
import { describe, expect, it } from 'vitest'

import { queueSongQueueFileIn } from './queue-file'

const tenantId = newId('tn')
const venueId = newId('vn')

describe("the web app's song queue file job (#525)", () => {
  it("queues the venue's file on the write's own transaction", async () => {
    const queue = { executeSql: async () => ({ rows: [] }) } as unknown as QueueExecutor
    const sent: { db: Db; name: string; data: object }[] = []
    await queueSongQueueFileIn(queue, { tenantId, venueId }, async (db, name, data) => {
      sent.push({ db, name, data })
      return 'job-1'
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.name).toBe(JOB_NAMES.publishSongQueue)
    expect(sent[0]?.data).toEqual({ tenantId, venueId })
    // The job rides in the caller's transaction (the outbox, #592): saved with the write or not at all.
    expect(sent[0]?.db).toBe(queue)
  })
})
