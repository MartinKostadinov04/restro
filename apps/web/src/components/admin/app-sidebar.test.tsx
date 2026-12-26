// @vitest-environment jsdom
// The admin sidebar. Off a venue's page (D74): the organisation's venues as items of their own,
// "All venues", "New venue" for owners and admins only. On a venue's page (D161, D217): the venue
// switcher, the places people work in, and one "Settings" that opens in place. Always: "Settings"
// holds the organisation's page for whoever opens it, and the footer the organisation (a switcher
// only for a person who belongs to several).
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { switchOrganization } from '@/server/actions'
import { createVenueAction, loadNewVenueSourcesAction } from '@/server/venues-actions'
import { renderWithIntl } from '@/test-utils'

import { AppSidebar } from './app-sidebar'
import { VenueBottomBar } from './venue-bottom-bar'
import { sortVenuesByName } from './venue-nav'

// The sidebar reads the URL through next/navigation: replace it with a small fake.
const navigation = vi.hoisted(() => ({
  pathname: '/venues',
  search: '',
  /** The query is not known yet: `useSearchParams` suspends, as it does on a full page load. */
  suspendSearch: false,
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: navigation.push }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => {
    if (navigation.suspendSearch) throw new Promise(() => {})
    return new URLSearchParams(navigation.search)
  },
}))
// Server actions and the sign-in client are not what these tests are about.
vi.mock('@/server/actions', () => ({ switchOrganization: vi.fn() }))
vi.mock('@/server/venues-actions', () => ({
  createVenueAction: vi.fn(),
  loadNewVenueSourcesAction: vi.fn(),
}))
vi.mock('@/i18n/actions', () => ({ setAdminLocale: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signOut: vi.fn() } }))

const VENUES = [
  { id: 'vn_zebra', name: 'zebra Lounge' },
  { id: 'vn_beta', name: 'Beta Bar', reservations: true },
  { id: 'vn_alpha', name: 'Alpha Club' },
]
const ONE_ORGANIZATION = [{ id: 'tn_one', name: 'Night Group' }]
const TWO_ORGANIZATIONS = [...ONE_ORGANIZATION, { id: 'tn_two', name: 'Other Group' }]

interface Options {
  pathname?: string
  search?: string
  /** Start with the sidebar collapsed to icons. */
  collapsed?: boolean
  canCreateVenue?: boolean
  staffOnly?: boolean
  organizationSettings?: boolean
  organizations?: typeof ONE_ORGANIZATION
  restroTeam?: boolean
  locale?: 'bg' | 'en'
}

function sidebarUi({
  pathname = '/venues',
  search = '',
  collapsed = false,
  canCreateVenue = true,
  staffOnly = false,
  organizationSettings = true,
  organizations = ONE_ORGANIZATION,
  restroTeam,
}: Options = {}) {
  navigation.pathname = pathname
  navigation.search = search
  return (
    <SidebarProvider defaultOpen={!collapsed}>
      <AppSidebar
        venues={VENUES}
        organizations={organizations}
        activeOrganizationId="tn_one"
        canCreateVenue={canCreateVenue}
        staffOnly={staffOnly}
        organizationSettings={organizationSettings}
        restroTeam={restroTeam}
        user={{ name: 'Maria Petrova', email: 'maria@example.com' }}
      />
    </SidebarProvider>
  )
}

/** The sidebar of one path, in one interface language. */
const renderSidebar = (options: Options = {}) =>
  renderWithIntl(sidebarUi(options), { locale: options.locale ?? 'en' })

const venueItems = () => screen.getAllByTestId('venue-nav-item')
/** What a venue item reads: the initial in its mark, then the name. */
const readsAs = (name: string) => `${[...name][0]?.toUpperCase()}${name}`
const venueNamed = (name: string) => {
  const item = venueItems().find((link) => link.textContent === readsAs(name))
  if (!item) throw new Error(`no venue item named ${name}`)
  return item
}

beforeEach(() => {
  navigation.suspendSearch = false
  navigation.push.mockReset()
  vi.mocked(switchOrganization).mockReset()
  // The New venue dialog asks for its sources when it opens: none connected, so By hand.
  vi.mocked(loadNewVenueSourcesAction).mockReset()
  vi.mocked(loadNewVenueSourcesAction).mockResolvedValue({
    ok: true,
    sources: { organizationSlug: 'night-group', instances: [] },
  })
})

describe('the Venues group', () => {
  it('lists every venue of the organisation by name, ignoring case and alphabet', () => {
    renderSidebar()
    expect(screen.getByText('Venues')).toBeTruthy()
    // "zebra Lounge" is written in lower case and still comes after "Beta Bar".
    expect(venueItems().map((link) => link.textContent)).toEqual(
      ['Alpha Club', 'Beta Bar', 'zebra Lounge'].map(readsAs),
    )
  })

  it('sorts Bulgarian names in alphabet order, and a tie by id', () => {
    const names = (list: { id: string; name: string }[]) => sortVenuesByName(list).map((v) => v.id)
    expect(
      names([
        { id: 'vn_3', name: 'Ъгъл' },
        { id: 'vn_2', name: 'Бар' },
        { id: 'vn_1', name: 'Аква' },
      ]),
    ).toEqual(['vn_1', 'vn_2', 'vn_3'])
    expect(
      names([
        { id: 'vn_b', name: 'Same' },
        { id: 'vn_a', name: 'same' },
      ]),
    ).toEqual(['vn_a', 'vn_b'])
  })

  it('has an "All venues" item for the overview, lit on the overview', () => {
    renderSidebar({ pathname: '/venues' })
    const all = screen.getByRole('link', { name: 'All venues' })
    expect(all.getAttribute('href')).toBe('/venues')
    expect(all.getAttribute('aria-current')).toBe('page')
  })

  it('shows "New venue" to owners and admins, who open the dialog from it', async () => {
    renderSidebar({ canCreateVenue: true })
    await userEvent.click(screen.getByRole('button', { name: 'New venue' }))
    expect(await screen.findByTestId('new-venue-dialog')).toBeTruthy()
  })

  it('opens the new venue once the dialog has made it', async () => {
    vi.mocked(createVenueAction).mockResolvedValue({ ok: true, venueId: 'vn_new' })
    renderSidebar({ canCreateVenue: true })
    await userEvent.click(screen.getByRole('button', { name: 'New venue' }))
    // Step 1: no POS is connected, so By hand is chosen already; step 2 asks for the name.
    await screen.findByTestId('new-venue-sources')
    await userEvent.click(screen.getByTestId('new-venue-next'))
    await userEvent.type(await screen.findByTestId('new-venue-name'), 'Sea Bar')
    await userEvent.click(screen.getByTestId('new-venue-submit'))
    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith('/venues/vn_new/studio'))
  })

  it('does not show "New venue" to members', () => {
    renderSidebar({ canCreateVenue: false })
    expect(screen.queryByRole('button', { name: 'New venue' })).toBeNull()
    expect(screen.queryByTestId('venue-nav-new')).toBeNull()
    // The rest of the group is there.
    expect(screen.getByRole('link', { name: 'All venues' })).toBeTruthy()
    expect(venueItems()).toHaveLength(VENUES.length)
  })

  it('shows every venue however many there are', () => {
    navigation.pathname = '/venues'
    const many = Array.from({ length: 60 }, (_, index) => ({
      id: `vn_${index}`,
      name: `Venue ${index + 1}`,
    }))
    renderWithIntl(
      <SidebarProvider>
        <AppSidebar
          venues={many}
          organizations={ONE_ORGANIZATION}
          activeOrganizationId="tn_one"
          canCreateVenue={false}
          staffOnly={false}
          organizationSettings
          user={{ name: 'Maria Petrova', email: 'maria@example.com' }}
        />
      </SidebarProvider>,
    )
    expect(venueItems()).toHaveLength(60)
    // "Venue 2" before "Venue 10": numbers count as numbers.
    const names = venueItems().map((link) => link.textContent ?? '')
    expect(names.indexOf(readsAs('Venue 2'))).toBeLessThan(names.indexOf(readsAs('Venue 10')))
  })
})

describe('on a venue’s page (D161)', () => {
  const groupLabels = () =>
    [...document.querySelectorAll('[data-sidebar="group-label"]')].map((label) => label.textContent)
  const entry = (key: string) => {
    const found = document.querySelector(`[data-nav="${key}"]`)
    if (!found) throw new Error(`no entry ${key}`)
    return found
  }
  const toggle = () => screen.getByTestId('nav-settings-toggle')
  /** Opens "Settings" where it is shut; on one of its pages it is open already. */
  const openSettings = async () => {
    if (toggle().getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle())
  }
  const current = () =>
    [...document.querySelectorAll('[data-nav][aria-current="page"]')].map((link) =>
      link.getAttribute('data-nav'),
    )

  it('draws the venue’s places, without headings, instead of the venues list', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/tonight' })
    expect(groupLabels()).toEqual([])
    expect(screen.queryAllByTestId('venue-nav-item')).toHaveLength(0)
    const places = [...document.querySelectorAll('[data-nav]')].map((link) => link.textContent)
    expect(places).toEqual(['Studio', 'Table manager', 'Tonight', 'Reservations'])
    expect(entry('studio').getAttribute('href')).toBe('/venues/vn_beta/studio')
    expect(entry('tables').getAttribute('href')).toBe('/venues/vn_beta/tables')
    expect(entry('tonight').getAttribute('href')).toBe('/venues/vn_beta/tonight')
    expect(entry('reservations').getAttribute('href')).toBe('/venues/vn_beta/reservations')
    expect(toggle().textContent).toBe('Settings')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')

    await openSettings()
    const list = screen.getByRole('list', { name: 'Settings' })
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['Venue', '/venues/vn_beta/settings'],
      ['Orders', '/venues/vn_beta/ordering/settings'],
      ['Reservations', '/venues/vn_beta/reservations/settings'],
      ['Organisation', '/settings'],
    ])
  })

  it('names the venue with its organisation under it (D217)', () => {
    renderSidebar({ pathname: '/venues/vn_beta/studio' })
    expect(screen.getByTestId('venue-switcher').textContent).toContain('Beta Bar Night Group')
  })

  it('opens "Settings" by itself on one of its pages, and stays open as the person goes on', () => {
    for (const pathname of ['/venues/vn_beta/settings', '/venues/vn_beta/ordering/settings']) {
      const { unmount } = renderSidebar({ pathname })
      expect(toggle().getAttribute('aria-expanded'), pathname).toBe('true')
      unmount()
    }
  })

  it('marks the closed "Settings" as the current one when the person closes it on its page', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/settings' })
    expect(toggle().getAttribute('aria-current')).toBeNull()
    await userEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(toggle().getAttribute('aria-current')).toBe('true')
    expect(toggle().getAttribute('data-active')).toBe('true')
  })

  it('opens with Enter, from the keyboard', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/studio' })
    toggle().focus()
    await userEvent.keyboard('{Enter}')
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    await userEvent.tab()
    expect(document.activeElement).toBe(entry('settings-venue'))
  })

  it('marks the open screen, and only it', () => {
    for (const [pathname, search, open] of [
      ['/venues/vn_beta/studio', 'menu=mn_1', 'studio'],
      ['/venues/vn_beta/design', 'menu=mn_1', 'studio'],
      ['/venues/vn_beta/tonight', 'view=log', 'tonight'],
      ['/venues/vn_beta/ordering/settings', 'section=alerts', 'settings-ordering'],
      ['/venues/vn_beta/reservations/settings', '', 'settings-reservations'],
      ['/venues/vn_beta/settings', 'section=staff', 'settings-venue'],
      ['/venues/vn_beta/settings', '', 'settings-venue'],
    ] as const) {
      const { unmount } = renderSidebar({ pathname, search })
      expect(current(), pathname).toEqual([open])
      unmount()
    }
  })

  it('marks the open screen from the path alone, while the query is still loading (#620)', () => {
    // A full page load suspends `useSearchParams`; the screen is in the path (#460), so the mark is
    // right from the first paint.
    navigation.suspendSearch = true
    renderSidebar({ pathname: '/venues/vn_beta/settings', search: 'section=staff' })
    expect(current()).toEqual(['settings-venue'])
  })

  it('marks no entry open on the venue’s own address, which sends on to a screen', () => {
    renderSidebar({ pathname: '/venues/vn_beta' })
    expect(entry('studio')).toBeTruthy()
    expect(current()).toHaveLength(0)
  })

  it('marks a tapped entry at once, before the page has answered', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/studio' })
    await openSettings()
    await userEvent.click(entry('settings-ordering'))
    expect(entry('settings-ordering').getAttribute('aria-current')).toBe('page')
    expect(entry('studio').getAttribute('aria-current')).toBeNull()
  })

  it('leaves the mark alone on a click that opens another browser tab', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/studio' })
    const user = userEvent.setup()
    await openSettings()
    await user.keyboard('{Control>}')
    await user.click(entry('settings-ordering'))
    await user.keyboard('{/Control}')
    expect(entry('settings-ordering').getAttribute('aria-current')).toBeNull()
    expect(entry('studio').getAttribute('aria-current')).toBe('page')
  })

  it('lists each Settings by whose it is, in Bulgarian too', async () => {
    for (const [locale, name, pages] of [
      ['en', 'Settings', ['Venue', 'Orders', 'Reservations', 'Organisation']],
      ['bg', 'Настройки', ['Заведение', 'Поръчки', 'Резервации', 'Организация']],
    ] as const) {
      const { unmount } = renderSidebar({ pathname: '/venues/vn_beta/settings', locale })
      const list = screen.getByRole('list', { name })
      expect(
        within(list)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual([...pages])
      // The visible name is the accessible name: no aria-label repeats it.
      for (const link of within(list).getAllByRole('link')) {
        expect(link.getAttribute('aria-label')).toBeNull()
      }
      unmount()
    }
  })

  it('wraps a long label instead of cutting it', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/settings' })
    for (const key of ['studio', 'settings-ordering']) {
      expect(entry(key).querySelector('span')?.className).toContain('whitespace-normal!')
    }
  })

  it('names every icon when folded, on hover', async () => {
    // One render per entry: in jsdom a closing tooltip keeps the pointer's grace area, so a second
    // hover in the same render never opens the next one.
    for (const [find, name] of [
      [() => entry('tonight'), 'Tonight'],
      [toggle, 'Settings'],
      [() => screen.getByTestId('user-menu'), 'Maria Petrova'],
    ] as const) {
      const { unmount } = renderSidebar({ pathname: '/venues/vn_beta', collapsed: true })
      await userEvent.hover(find())
      expect((await screen.findByRole('tooltip')).textContent).toBe(name)
      unmount()
    }
  })

  it('opens "Settings" as a small menu when folded, which leaves the side menu folded', async () => {
    renderSidebar({ pathname: '/venues/vn_beta/settings', collapsed: true })
    // Marked, since its pages are out of sight.
    expect(toggle().getAttribute('aria-current')).toBe('true')
    expect(screen.queryByRole('menu')).toBeNull()
    await userEvent.click(toggle())
    const items = within(await screen.findByRole('menu')).getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Venue',
      'Orders',
      'Reservations',
      'Organisation',
    ])
    expect(items[0]?.getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('[data-slot="sidebar"]')?.getAttribute('data-state')).toBe(
      'collapsed',
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(document.activeElement).toBe(toggle())
  })

  it('lists the night’s reservations only where the person works them (#326)', () => {
    renderSidebar({ pathname: '/venues/vn_alpha' })
    expect(document.querySelector('[data-nav="reservations"]')).toBeNull()
  })

  it('keeps the module’s Settings for them, read-only where the role lacks the right', async () => {
    renderSidebar({ pathname: '/venues/vn_alpha' })
    await openSettings()
    expect(entry('settings-reservations')).toBeTruthy()
  })

  it('switches venue from the venue’s name, on the same screen and nothing else of it (C1)', async () => {
    renderSidebar({
      pathname: '/venues/vn_alpha/ordering/settings',
      search: 'section=alerts&view=log',
    })
    const switcher = screen.getByTestId('venue-switcher')
    expect(screen.getByRole('button', { name: 'Alpha Club Night Group, Switch venue' })).toBe(
      switcher,
    )
    await userEvent.click(switcher)
    const items = await screen.findAllByTestId('venue-nav-item')
    expect(items.map((item) => item.getAttribute('data-venue-id'))).toEqual([
      'vn_alpha',
      'vn_beta',
      'vn_zebra',
    ])
    expect(items[1]?.getAttribute('href')).toBe('/venues/vn_beta/ordering/settings?section=alerts')
    expect(items[0]?.getAttribute('aria-current')).toBe('page')
    expect(screen.getByTestId('venue-nav-all').getAttribute('href')).toBe('/venues')
    expect(screen.getByTestId('venue-nav-new')).toBeTruthy()
  })

  it('carries only the screen to another venue', async () => {
    for (const [pathname, search, href] of [
      ['/venues/vn_alpha/tonight', 'view=log&day=2026-11-18', '/venues/vn_beta/tonight'],
      ['/venues/vn_alpha/studio', 'menu=mn_1&item=nd_2', '/venues/vn_beta/studio'],
      ['/venues/vn_alpha/nonsense', '', '/venues/vn_beta/studio'],
      ['/venues/vn_alpha', '', '/venues/vn_beta/studio'],
    ] as const) {
      const { unmount } = renderSidebar({ pathname, search })
      await userEvent.click(screen.getByTestId('venue-switcher'))
      const beta = (await screen.findAllByTestId('venue-nav-item')).find(
        (item) => item.getAttribute('data-venue-id') === 'vn_beta',
      )
      expect(beta?.getAttribute('href'), search).toBe(href)
      unmount()
    }
  })

  it('offers members no new venue in the switcher', async () => {
    renderSidebar({ pathname: '/venues/vn_alpha', canCreateVenue: false })
    await userEvent.click(screen.getByTestId('venue-switcher'))
    await screen.findAllByTestId('venue-nav-item')
    expect(screen.queryByTestId('venue-nav-new')).toBeNull()
  })

  it('gives a staff-only sign-in the venue’s name alone: nothing to switch to, no Restro link (C4)', () => {
    renderSidebar({ pathname: '/venues/vn_alpha', staffOnly: true })
    const name = screen.getByTestId('venue-switcher')
    expect(name.tagName).toBe('DIV')
    expect(name.textContent).toContain('Alpha Club')
    expect(screen.queryByRole('button', { name: /Switch venue/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /Restro/ })).toBeNull()
  })

  it('shows Restro’s mark without a link to the venues for a staff-only sign-in elsewhere', () => {
    renderSidebar({ pathname: '/settings', staffOnly: true })
    expect(screen.getByText('Restro')).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Restro/ })).toBeNull()
  })

  it('lists a staff-only sign-in its venue elsewhere, with no All venues and no new venue (C4)', () => {
    renderSidebar({ pathname: '/settings', staffOnly: true, canCreateVenue: true })
    expect(screen.getAllByTestId('venue-nav-item').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('venue-nav-all')).toBeNull()
    expect(screen.queryByTestId('venue-nav-new')).toBeNull()
  })
})

describe('the organisation’s page in "Settings"', () => {
  const toggle = () => screen.queryByTestId('nav-settings-toggle')

  it('opens /settings, the only page listed off a venue’s page', async () => {
    renderSidebar()
    await userEvent.click(screen.getByTestId('nav-settings-toggle'))
    const settings = screen.getByRole('link', { name: 'Organisation' })
    expect(settings.textContent).toBe('Organisation')
    expect(settings.getAttribute('href')).toBe('/settings')
    expect(settings.getAttribute('aria-current')).toBeNull()
  })

  it('is not listed for a person the organisation’s Settings refuse (D157)', () => {
    // A staff-only sign-in opens no Settings page at all: there is no "Settings".
    renderSidebar({ pathname: '/venues', staffOnly: true, organizationSettings: false })
    expect(toggle()).toBeNull()
  })

  it('does not stay marked after the person leaves its page', async () => {
    const { rerender } = renderSidebar()
    await userEvent.click(screen.getByTestId('nav-settings-toggle'))
    await userEvent.click(screen.getByTestId('nav-settings'))
    for (const pathname of ['/settings/general', '/venues']) {
      rerender(sidebarUi({ pathname }))
    }
    expect(screen.getByTestId('nav-settings').getAttribute('aria-current')).toBeNull()
  })

  it('lights it on every settings page of the organisation, "Settings" open', () => {
    renderSidebar({ pathname: '/settings/integrations' })
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('nav-settings').getAttribute('aria-current')).toBe('page')
    expect(venueItems().every((link) => link.getAttribute('aria-current') === null)).toBe(true)
  })

  it('speaks Bulgarian first-class', () => {
    renderSidebar({ pathname: '/settings', locale: 'bg' })
    expect(screen.getByText('Заведения', { selector: '[data-sidebar="group-label"]' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Всички заведения' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Ново заведение' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Настройки' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Организация' })).toBeTruthy()
  })
})

describe('on a phone (D217)', () => {
  const draw = () => {
    const original = window.matchMedia
    window.matchMedia = (query: string) => ({ ...original(query), matches: true })
    navigation.pathname = '/venues/vn_beta/tonight'
    renderWithIntl(
      <SidebarProvider>
        <AppSidebar
          venues={VENUES}
          organizations={ONE_ORGANIZATION}
          activeOrganizationId="tn_one"
          canCreateVenue
          staffOnly={false}
          organizationSettings
          user={{ name: 'Maria Petrova', email: 'maria@example.com' }}
        />
        <SidebarTrigger />
        <VenueBottomBar venues={[{ id: 'vn_beta', screens: ['tonight', 'studio', 'settings'] }]} />
      </SidebarProvider>,
    )
    return () => {
      window.matchMedia = original
    }
  }

  it('☰ and More open the same menu, and Escape gives the focus back', async () => {
    const restore = draw()
    try {
      for (const name of ['Open the menu', 'More']) {
        const opener = screen.getByRole('button', { name })
        await userEvent.click(opener)
        const sheet = await screen.findByRole('dialog')
        expect(within(sheet).getByTestId('venue-switcher')).toBeTruthy()
        expect(within(sheet).getByTestId('nav-settings-toggle')).toBeTruthy()
        await userEvent.keyboard('{Escape}')
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        await waitFor(() => expect(document.activeElement).toBe(opener))
      }
    } finally {
      restore()
    }
  })
})

describe('the footer', () => {
  it('shows the organisation’s name only, for a person who belongs to one', () => {
    renderSidebar({ organizations: ONE_ORGANIZATION })
    expect(within(screen.getByTestId('organization-name')).getByText('Night Group')).toBeTruthy()
    expect(screen.queryByTestId('organization-switcher')).toBeNull()
    // Off a venue's page there is no venue switcher: the venues are in the list above.
    expect(screen.queryByTestId('venue-switcher')).toBeNull()
  })

  it('has an organisation switcher for a person who belongs to several', async () => {
    renderSidebar({ organizations: TWO_ORGANIZATIONS })
    expect(screen.queryByTestId('organization-name')).toBeNull()
    await userEvent.click(screen.getByTestId('organization-switcher'))
    await userEvent.click(await screen.findByRole('menuitem', { name: /Other Group/ }))
    expect(switchOrganization).toHaveBeenCalledWith('tn_two')
  })

  it('gives Restro’s team, and nobody else, the way back to every organisation (D211)', () => {
    const { unmount } = renderSidebar()
    expect(screen.queryByTestId('nav-all-organizations')).toBeNull()
    unmount()
    renderSidebar({ restroTeam: true })
    const link = screen.getByTestId('nav-all-organizations')
    expect(link.textContent).toBe('All organisations')
    expect(link.getAttribute('href')).toBe('/organizations')
  })

  it('keeps the user menu', () => {
    renderSidebar()
    expect(within(screen.getByTestId('user-menu')).getByText('Maria Petrova')).toBeTruthy()
  })
})

describe('the sidebar collapsed to icons', () => {
  it('shows the initial of each venue, and the name as a tooltip', async () => {
    renderSidebar({ collapsed: true })
    const beta = venueNamed('Beta Bar')
    // The initial is drawn beside the name (the name is clipped away by the narrow button).
    expect(beta.textContent).toBe(readsAs('Beta Bar'))
    await userEvent.hover(beta)
    expect((await screen.findByRole('tooltip')).textContent).toBe('Beta Bar')
  })

  it('names the other items too', async () => {
    renderSidebar({ collapsed: true })
    await userEvent.hover(screen.getByTestId('nav-settings-toggle'))
    expect((await screen.findByRole('tooltip')).textContent).toBe('Settings')
  })

  it('shows no tooltip while the sidebar is open: the names are in view', async () => {
    renderSidebar({ collapsed: false })
    await userEvent.hover(venueNamed('Beta Bar'))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})
