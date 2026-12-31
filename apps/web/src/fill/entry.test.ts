// Who gets into "Fill in from a file" (D208): the button, and the address itself.
import { describe, expect, it, vi } from 'vitest'

import FillFromFilePage from '../../app/(admin)/venues/[venueId]/studio/fill/page'
import { fillHrefOf } from './entry'

const role = vi.hoisted(() => ({ current: 'owner' }))
const notFound = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('not found')
  }),
)
vi.mock('next/navigation', () => ({ notFound, redirect: vi.fn() }))
vi.mock('@/server/venue-page-guard', () => ({
  keepScreenAddress: vi.fn(),
  venuePageGuard: async () => ({
    organization: { id: 'org_1', role: role.current },
    venue: { id: 'vn_1', slug: 'club', timezone: 'Europe/Sofia', serviceDayEndsAt: '07:00' },
  }),
}))
vi.mock('@/server/composer/menu', () => ({
  composerMenusOf: async () => ({ current: { id: 'mn_1' } }),
}))
vi.mock('@/server/fill/page', () => ({
  readFillPage: async () => ({ names: {}, source: '', publishesItself: false }),
}))
// The proof the page's reads ask for; who gets it is `composer/access`'s to say, not this test's.
vi.mock('@/server/composer/access', () => ({ menuToShow: async () => ({}) }))
vi.mock('@/server/db', () => ({ getPool: () => ({}) }))
vi.mock('@/components/admin/venue-screen-frame', () => ({
  VenueScreenFrame: () => null,
  venueScreenMetadata: vi.fn(),
}))
vi.mock('@/fill/fill-page', () => ({ FillPage: () => null }))

const open = () =>
  FillFromFilePage({
    params: Promise.resolve({ venueId: 'vn_1' }),
    searchParams: Promise.resolve({}),
  })

describe('the way in', () => {
  it('has a button for who may edit a menu with items', () => {
    expect(fillHrefOf('owner', 'vn_1', 'mn_1', 3)).toBe('/venues/vn_1/studio/fill?menu=mn_1')
    expect(fillHrefOf('admin', 'vn_1', 'mn_1', 3)).toBeDefined()
  })

  it('has none for a manager, a member or a menu without items', () => {
    expect(fillHrefOf('manager', 'vn_1', 'mn_1', 3)).toBeUndefined()
    expect(fillHrefOf('member', 'vn_1', 'mn_1', 3)).toBeUndefined()
    expect(fillHrefOf('owner', 'vn_1', 'mn_1', 0)).toBeUndefined()
  })

  it.each(['manager', 'member'])('answers the address with a 404 for a %s', async (one) => {
    role.current = one
    await expect(open()).rejects.toThrow('not found')
  })

  it('opens the address for an owner', async () => {
    role.current = 'owner'
    await expect(open()).resolves.toBeTruthy()
  })
})
