// A save of the venue's song settings queues the venue's song queue file in its own transaction
// (#529). Two of the settings decide the file's contents outright: names (D171's double opt-in) and
// the switch. This test holds that the options the actions pass queue the job for that venue and no
// other, on the transaction they were given, and write nothing themselves (rule 1).
import { JOB_NAMES, newId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'
import { describe, expect, it, vi } from 'vitest'

const sent: { db: unknown; name: string; data: object }[] = []
vi.mock('../jobs', () => ({
  enqueueJobIn: async (db: unknown, name: string, data: object) => {
    sent.push({ db, name, data })
    return 'job-1'
  },
}))

import { queueSongSettingsFile } from './songs-file'

const tenantId = newId('tn')
const venueId = newId('vn')

describe('the song settings save queues the room’s queue file (#529)', () => {
  it("queues the venue's file on the save's own transaction", async () => {
    const queue = { executeSql: async () => ({ rows: [] }) } as unknown as QueueExecutor
    const options = queueSongSettingsFile({ tenantId, venueId })
    expect(options.queueJobs).toBeTypeOf('function')
    await options.queueJobs?.({ status: 'accepted', details: {} } as never, queue, [] as never)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.name).toBe(JOB_NAMES.publishSongQueue)
    expect(sent[0]?.data).toEqual({ tenantId, venueId })
    // The outbox: saved with the change or not at all.
    expect(sent[0]?.db).toBe(queue)
  })
})
