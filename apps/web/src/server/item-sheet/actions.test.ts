// A read of the item panel that fails is not a refusal (#1274): it throws, so the panel says it
// failed and offers to try again, instead of saying the item is gone or has no history.
// The real actions on a real Postgres, with only the service made to fail.
import { randomUUID } from 'node:crypto'

import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { loadItemHistoryAction, loadItemSheetAction } from './actions'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)
vi.mock('./service', async (original) => ({
  ...(await original<typeof import('./service')>()),
  loadItemSheet: async () => {
    throw new Error('database gone')
  },
  loadHistory: async () => {
    throw new Error('database gone')
  },
}))

describe.skipIf(!hasDatabase)('a failed read of the item panel', () => {
  let owner: pg.Pool
  let app: DbPool
  let org: SeededOrg

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, `SHEET${randomUUID().slice(0, 6).toUpperCase()}`)
    asked.person = {
      userId: org.ownerId,
      tenantId: org.tenantId,
      role: 'owner',
      sessionId: randomUUID(),
    }
  }, 60_000)

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  const request = () => {
    const venue = org.venues[0]
    return { target: { venueId: venue.id, menuId: venue.menu }, itemId: venue.item }
  }

  it('is not answered as "not in this venue"', async () => {
    await expect(loadItemSheetAction(request())).rejects.toThrow('item_sheet_read_failed')
  })

  it('is not answered as an empty history', async () => {
    await expect(loadItemHistoryAction(request())).rejects.toThrow('item_sheet_read_failed')
  })
})
