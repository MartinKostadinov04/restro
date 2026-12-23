// What an entry of the organisation may be (D212): never a night's, never about one venue's rows.
// Refused before the database is asked, so no database is needed.
import type { WriteTx } from '@restro/db/write'
import { describe, expect, it } from 'vitest'

import { appendOrganizationLogEntry, type LogEntryInput } from '../log'

const scope = {
  tenantId: 'tn_1',
  provenance: { source: 'restro', actor: 'system', jobId: 'job-1' },
  via: 'worker',
} as const

/** A transaction nothing may touch. */
const untouched = new Proxy({} as WriteTx, {
  get: () => {
    throw new Error('the database was asked')
  },
})

const append = (entry: LogEntryInput) => appendOrganizationLogEntry(untouched, scope, entry)

describe('an entry of the organisation', () => {
  it('is never a kind kept with a night', async () => {
    await expect(append({ kind: 'sitting.opened' })).rejects.toThrow('belongs to a venue')
  })

  it.each(['sentOrderId', 'tableId', 'sittingId', 'reservationId', 'guestId'])(
    'never names a %s',
    async (key) => {
      const entry = { kind: 'role.changed', [key]: 'xx_1' } as unknown as LogEntryInput
      await expect(append(entry)).rejects.toThrow()
      await expect(append(entry)).rejects.not.toThrow('the database was asked')
    },
  )
})
