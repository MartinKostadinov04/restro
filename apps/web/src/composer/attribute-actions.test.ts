// What the Studio's attribute actions answer, on a real Postgres as restro_app (#1447). Who may ask
// is held for every action in `../server/action/asked.test.ts` and `../server/security`.
import { type AttributeKey, newId } from '@restro/core'
import { findOrCreateAttribute } from '@restro/core/apply'
import { seedAuthority } from '@restro/core/seed-authority'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '@/server/db'
import { asked, seen } from '@/server/security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '@/server/security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '@/server/test-database'

import { updateAttributeAction } from './attribute-actions'

vi.mock('@/server/session', async () => {
  return (await import('@/server/security/attack-session')).sessionModule
})
vi.mock('next/cache', async () => (await import('@/server/security/attack-session')).cacheModule)
vi.mock('next/headers', async () => {
  return (await import('@/server/security/attack-session')).headersModule
})
vi.mock('@/server/jobs', async () => (await import('@/server/security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('@/server/security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('a venue’s attributes, renamed (as restro_app)', () => {
  let owner: pg.Pool
  let org: SeededOrg

  const rename = (key: string, name: string) =>
    updateAttributeAction({
      venueId: org.venues[0].id,
      key: key as AttributeKey,
      label: { bg_BG: name },
    })

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    org = await seedOrg(getPool(), owner, 'ATTR')
  }, 60_000)

  beforeEach(() => {
    seen.reset()
    const { ownerId: userId, tenantId } = org
    asked.person = { userId, tenantId, role: 'owner', sessionId: `s-${userId}` }
  })

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('a name another attribute has is refused by a code of its own, another one is saved', async () => {
    const other = await findOrCreateAttribute(getPool(), seedAuthority(org.tenantId), {
      venueId: org.venues[0].id,
      label: { bg_BG: 'Made up' },
      guestsSee: true,
    })
    if (!other.ok) throw new Error(other.error)
    const { key } = other.attribute
    expect(await rename(key, 'ATTR attribute')).toEqual({
      ok: false,
      error: 'attribute_name_taken',
    })
    expect(await rename(key, 'Made up too')).toMatchObject({ ok: true })
  }, 30_000)

  it('an attribute that is not there is not found', async () => {
    expect(await rename(`attr_${newId('nd').slice(3).padEnd(24, '0')}`, 'Made up')).toEqual({
      ok: false,
      error: 'not_found',
    })
  }, 30_000)
})
