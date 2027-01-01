// Somebody who may see the menu and nothing of its publishing gets the Studio: the publish header
// and its warnings leave themselves out instead of taking the page away (#1274).
// On a real Postgres as restro_app.
import { randomUUID } from 'node:crypto'

import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { publishKeysToShow, publishStateToShow, versionsToShow } from './access'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('the publish header for somebody who only sees the menu', () => {
  let owner: pg.Pool
  let app: DbPool
  let org: SeededOrg

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, `BAR${randomUUID().slice(0, 6).toUpperCase()}`)
    const venue = org.venues[0]
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      venue.staff,
      org.memberId,
    ])
    await owner.query('update restro.roles set permissions = $2, kind = null where id = $1', [
      venue.role,
      ['menu.see'],
    ])
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: randomUUID(),
    }
  }, 60_000)

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('has nothing to show, and does not answer 404', async () => {
    await expect(publishStateToShow(org.venues[0].id)).resolves.toBeNull()
  })

  it('draws no versions card, and does not answer 404', async () => {
    await expect(versionsToShow(org.venues[0].id)).resolves.toBeNull()
  })

  it.each([
    ['a sign-in of yesterday', new Date(Date.now() - 24 * 60 * 60 * 1000)],
    ['a sign-in of just now', new Date()],
  ])('offers an owner Unpublish after %s: the action asks for the password', async (_, at) => {
    const before = asked.person
    asked.person = {
      userId: org.ownerId,
      tenantId: org.tenantId,
      role: 'owner',
      sessionId: randomUUID(),
      signedInAt: at,
    }
    try {
      await expect(publishKeysToShow(org.venues[0].id)).resolves.toContain('venue.offline')
    } finally {
      asked.person = before
    }
  })

  it('offers no button to somebody who holds none of them', async () => {
    await expect(publishKeysToShow(org.venues[0].id)).resolves.toEqual([])
  })
})
