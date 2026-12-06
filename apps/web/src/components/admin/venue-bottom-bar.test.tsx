// @vitest-environment jsdom
// The phone's bottom bar as drawn (#464): its places and More, the open one marked, nothing off a
// venue's page, nothing with fewer than two destinations.
import type { VenueScreen } from '@restro/core'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { VenueBottomBar } from './venue-bottom-bar'

const navigation = vi.hoisted(() => ({ pathname: '/venues/vn_a/tonight', search: '' }))
vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
}))

const ALL: readonly VenueScreen[] = [
  'studio',
  'tables',
  'design',
  'tonight',
  'ordering-settings',
  'reservations',
  'reservations-settings',
  'settings',
]

const draw = (screens: readonly VenueScreen[] = ALL) =>
  renderWithIntl(<VenueBottomBar venues={[{ id: 'vn_a', screens }]} />)

const barLinks = () =>
  within(screen.getByRole('navigation', { name: 'Venue screens' })).getAllByRole('link')

beforeEach(() => {
  navigation.pathname = '/venues/vn_a/tonight'
  navigation.search = ''
})

describe('the bottom bar', () => {
  it('lists Reservations, Tonight and Studio, then More, and marks the open screen', () => {
    draw()
    const links = barLinks()
    expect(links.map((link) => link.textContent)).toEqual(['Reservations', 'Tonight', 'Studio'])
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/venues/vn_a/reservations',
      '/venues/vn_a/tonight',
      '/venues/vn_a/studio',
    ])
    expect(links.filter((link) => link.getAttribute('aria-current') === 'page')).toEqual([links[1]])
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy()
  })

  it('More lists only what the bar lacks, each Settings by whose it is (K7, K17)', async () => {
    draw()
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Table manager',
      'Design',
      'Ordering settings',
      'Reservation settings',
      'Venue settings',
    ])
    expect(screen.getByRole('menuitem', { name: 'Design' }).getAttribute('href')).toBe(
      '/venues/vn_a/design',
    )
  })

  it('marks More when the open screen is one of its', () => {
    navigation.pathname = '/venues/vn_a/settings'
    draw()
    expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-current')).toBe('page')
    for (const link of barLinks()) expect(link.getAttribute('aria-current')).toBeNull()
  })

  it('carries the Studio’s open menu to the Design page', async () => {
    navigation.pathname = '/venues/vn_a/studio'
    navigation.search = 'menu=mn_1'
    draw()
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Design' }).getAttribute('href')).toBe(
      '/venues/vn_a/design?menu=mn_1',
    )
  })

  it('has no More where the bar lacks nothing', () => {
    draw(['reservations', 'tonight'])
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
    expect(barLinks()).toHaveLength(2)
  })

  it('is not drawn with one destination, or off a venue’s page', () => {
    const { unmount } = draw(['tonight'])
    expect(screen.queryByRole('navigation')).toBeNull()
    unmount()
    navigation.pathname = '/venues'
    draw()
    expect(screen.queryByRole('navigation')).toBeNull()
  })
})
