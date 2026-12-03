// A module switch that can change the organisation index queues its republish (#728). The index
// carries `song_requests` and no other module fact: switching it on or off queues
// `publish-organization-index` for the tenant; switching ordering or reservations queues nothing.
// If a later change puts another module's fact into the index, the last test is the one to update.
import { JOB_NAMES, newId } from '@restro/core'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../jobs', () => ({ enqueueJob: vi.fn() }))
vi.mock('../log', () => ({ logError: vi.fn() }))

import { queueIndexForModules } from './modules-index'

const tenantId = newId('tn')

function sender() {
  return vi.fn(async (..._args: unknown[]) => 'job-1')
}

describe('the module switch republishes the organisation index (#728)', () => {
  it.each([true, false])(
    'queues the index for the tenant when song_requests goes to %s',
    async (on) => {
      const enqueue = sender()
      const queued = await queueIndexForModules(tenantId, { song_requests: on }, enqueue as never)
      expect(queued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(JOB_NAMES.publishOrganizationIndex, { tenantId })
    },
  )

  it.each(['ordering', 'reservations'] as const)(
    'queues nothing when %s is switched: the index carries no fact of it',
    async (module) => {
      for (const on of [true, false]) {
        const enqueue = sender()
        const queued = await queueIndexForModules(tenantId, { [module]: on }, enqueue as never)
        expect(queued).toBe(true)
        expect(enqueue).not.toHaveBeenCalled()
      }
    },
  )

  it('is a late file, not a failed switch, when the job cannot be queued', async () => {
    const enqueue = vi.fn(async () => {
      throw new Error('queue down')
    })
    await expect(
      queueIndexForModules(tenantId, { song_requests: true }, enqueue as never),
    ).resolves.toBe(false)
  })
})
