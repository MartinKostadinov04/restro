// @vitest-environment jsdom
// The phone's bottom bar as drawn (#464, D217): its places and More, the open one marked, nothing off a
// venue's page, nothing with fewer than two destinations.
import type { VenueScreen } from '@restro/core'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SidebarProvider, useSidebar } from '@/components/ui/sidebar'
import { renderWithIntl } from '@/test-utils'

import { VenueBottomBar } from './venue-bottom-bar'

const navigation = vi.hoisted(() => ({ pathname: '/venues/vn_a/tonight' }))
vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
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

/** Whether the side menu's sheet was asked to open (the sidebar itself is app-sidebar.test's). */
function SheetState() {
  return <output>{useSidebar().openMobile ? 'menu open' : 'menu shut'}</output>
}

const draw = (screens: readonly VenueScreen[] = ALL) =>
  renderWithIntl(
    <SidebarProvider>
      <VenueBottomBar venues={[{ id: 'vn_a', screens }]} />
      <SheetState />
    </SidebarProvider>,
  )

const barLinks = () =>
  within(screen.getByRole('navigation', { name: 'Venue screens' })).getAllByRole('link')

beforeEach(() => {
  navigation.pathname = '/venues/vn_a/tonight'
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

  it('More opens the whole side menu, and draws no menu of its own (D217)', async () => {
    draw()
    const more = screen.getByRole('button', { name: 'More' })
    expect(more.getAttribute('aria-haspopup')).toBe('dialog')
    expect(screen.getByRole('status').textContent).toBe('menu shut')
    await userEvent.click(more)
    expect(screen.getByRole('status').textContent).toBe('menu open')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('marks More when the open screen is one the bar lacks', () => {
    navigation.pathname = '/venues/vn_a/settings'
    draw()
    expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-current')).toBe('page')
    for (const link of barLinks()) expect(link.getAttribute('aria-current')).toBeNull()
  })

  it('marks Studio on Design, which is one of its views (D129)', () => {
    navigation.pathname = '/venues/vn_a/design'
    draw()
    const current = barLinks().filter((link) => link.getAttribute('aria-current') === 'page')
    expect(current.map((link) => link.textContent)).toEqual(['Studio'])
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
