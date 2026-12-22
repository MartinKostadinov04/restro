// Who may ask for the list and the preview of "Fill in from a file" (D208), on a real Postgres as
// restro_app, through the real actions: an owner or admin on their own sign-in. Another
// organisation's owner and the shared tablet are attacked with every action (`../security`).
import { DEFAULT_ROLE_PERMISSIONS } from '@restro/core/service'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked, seen } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { loadFillListAction, previewFillAction } from './actions'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('fill in from a file, who may ask (as restro_app)', () => {
  let owner: pg.Pool
  let org: SeededOrg

  const as = (role: 'owner' | 'admin' | 'member', sessionId?: string) => {
    const userId = { owner: org.ownerId, admin: org.adminId, member: org.memberId }[role]
    asked.person = {
      userId,
      tenantId: org.tenantId,
      role,
      sessionId: sessionId ?? `s-${userId}`,
    }
  }
  const target = (menu = org.venues[0].menu) => ({ venueId: org.venues[0].id, menuId: menu })
  const preview = (over: object = {}) => ({
    ...target(),
    rows: [{ cells: { code: org.venues[0].item, 'description.en_US': 'Made up' }, replace: false }],
    ...over,
  })

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    org = await seedOrg(getPool(), owner, 'FILL')
    // The member is a manager of the venue: they open its Studio, and do not edit its menu.
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      org.venues[0].staff,
      org.memberId,
    ])
    await owner.query('update restro.venue_roles set permissions = $2::jsonb where id = $1', [
      org.venues[0].role,
      JSON.stringify(DEFAULT_ROLE_PERMISSIONS.manager),
    ])
  }, 60_000)

  beforeEach(() => seen.reset())

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('an owner and an admin get the list and the preview', async () => {
    for (const role of ['owner', 'admin'] as const) {
      as(role)
      expect(await loadFillListAction(target())).toMatchObject({
        ok: true,
        list: { items: [{ code: org.venues[0].item, name: 'FILL item', price: '4,50\u00a0€' }] },
      })
      expect(await previewFillAction(preview())).toMatchObject({
        ok: true,
        rows: [{ kind: 'matched', cells: [{ cell: 'description.en_US', answer: 'new' }] }],
      })
    }
  }, 30_000)

  it('a member who manages the venue, and the shared tablet, are refused', async () => {
    const refusal = { ok: false, error: 'not_allowed' }
    as('member')
    expect(await loadFillListAction(target())).toEqual(refusal)
    expect(await previewFillAction(preview())).toEqual(refusal)
    as('owner', org.venues[0].deviceSession)
    expect(await loadFillListAction(target())).toEqual(refusal)
    expect(await previewFillAction(preview())).toEqual(refusal)
  }, 30_000)

  it('the menu of another venue is not found, in the same organisation too', async () => {
    as('owner')
    const refusal = { ok: false, error: 'not_found' }
    expect(await loadFillListAction(target(org.venues[1].menu))).toEqual(refusal)
    expect(await previewFillAction(preview(target(org.venues[1].menu)))).toEqual(refusal)
  }, 30_000)

  it('takes up to 100 rows, each with the list’s own cells', async () => {
    as('owner')
    const row = { cells: { name: 'x' }, replace: false }
    expect(await previewFillAction(preview({ rows: Array(100).fill(row) }))).toMatchObject({
      ok: true,
    })
    for (const wrong of [
      { rows: Array(101).fill(row) },
      { rows: [] },
      { rows: [{ ...row, cells: { allergens: 'milk' } }] },
      { rows: [{ ...row, asset: 'https://pictures.example/1.png' }] },
      { rows: [{ ...row, writes: [] }] },
      { rows: [{ cells: { name: 'x' } }] },
      { rows: [{ ...row, replace: 'yes' }] },
      { replace: true },
      { venueId: 'x' },
    ]) {
      expect(await previewFillAction(preview(wrong)), JSON.stringify(wrong).slice(0, 80)).toEqual({
        ok: false,
        error: 'invalid',
      })
    }
    expect(seen.errors).toEqual([])
  }, 30_000)
})
