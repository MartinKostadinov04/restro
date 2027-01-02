// @vitest-environment jsdom
import { MODULES_BEFORE_THE_SWITCH } from '@restro/core'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'
import { DeviceScreenRow } from './device-screen-row'
import {
  canonicalScreenAddress,
  FIRST_SECTION_OF,
  firstSectionOf,
  hoursModuleOf,
  hoursQueryOf,
  hoursScreenOf,
  legacyVenueAddress,
  NO_SETTINGS_RIGHTS,
  SETTINGS_MODULE_OF,
  type SettingsModule,
  screenAddressRedirect,
  screenOfDeviceTab,
  screenOfTab,
  settingsSectionAt,
  settingsSectionOf,
  settingsSectionsOf,
  sharedDeviceTabsOf,
  tabOfScreen,
  WORKSPACE_TAB_DEFS,
  workspaceTabOf,
} from './workspace-tab-defs'
import { SettingsSections } from './workspace-tabs'

// The sections read and write the URL through next/navigation: replace it with a small fake.
const navigation = vi.hoisted(() => ({
  replace: vi.fn(),
  pathname: '/venues/vn_demo/settings',
  search: '',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn() }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(navigation.search),
}))

beforeEach(() => {
  navigation.replace.mockReset()
  navigation.pathname = '/venues/vn_demo/settings'
  navigation.search = ''
})

describe('the venue’s screens, declared once', () => {
  it('names each tab’s screen, and the screen back (#460)', () => {
    for (const { value } of WORKSPACE_TAB_DEFS) expect(tabOfScreen(screenOfTab(value))).toBe(value)
    expect(tabOfScreen('design')).toBeNull()
    expect(tabOfScreen('ordering-settings')).toBeNull()
  })

  it('gives a shared device Tonight, and Reservations only with its key (D122 §7, #326)', () => {
    expect(sharedDeviceTabsOf({ reservations: true }).map((tab) => tab.value)).toEqual([
      'tonight',
      'reservations',
    ])
    expect(sharedDeviceTabsOf().map((tab) => tab.value)).toEqual(['tonight'])
  })

  it('takes an off module’s tab from a shared device (D155, #461)', () => {
    const tabs = (ordering: boolean, reservations: boolean) =>
      sharedDeviceTabsOf({ reservations: true }, { ordering, reservations }).map((tab) => tab.value)
    expect(tabs(false, true)).toEqual(['reservations'])
    expect(tabs(true, false)).toEqual(['tonight'])
    expect(tabs(false, false)).toEqual([])
  })

  it('adds the song requests after Tonight and Reservations, only with the module and the key (#717)', () => {
    const on = { ordering: true, reservations: true, song_requests: true }
    const tabs = (rights: { reservations: boolean; songs?: boolean }, modules = on) =>
      sharedDeviceTabsOf(rights, modules).map((tab) => tab.value)
    expect(tabs({ reservations: true, songs: true })).toEqual(['tonight', 'reservations', 'songs'])
    // No `songs.queue`: no song-requests tab.
    expect(tabs({ reservations: true, songs: false })).toEqual(['tonight', 'reservations'])
    expect(tabs({ reservations: true })).toEqual(['tonight', 'reservations'])
    // The module off: the key alone gives nothing.
    expect(tabs({ reservations: true, songs: true }, { ...on, song_requests: false })).toEqual([
      'tonight',
      'reservations',
    ])
    expect(screenOfDeviceTab('songs')).toBe('songs')
    expect(screenOfDeviceTab('tonight')).toBe('tonight')
  })

  it('reads an old tab where its content went (D97, D129, CF-09b)', () => {
    expect(workspaceTabOf('publishing')).toBe('settings')
    expect(workspaceTabOf('integration')).toBe('settings')
    expect(workspaceTabOf('composer')).toBe('studio')
    expect(workspaceTabOf('design')).toBe('studio')
    expect(workspaceTabOf('reservations')).toBe('studio')
    expect(workspaceTabOf('reservations', { reservations: true })).toBe('reservations')
    expect(workspaceTabOf('nonsense')).toBe('studio')
  })
})

describe('DeviceScreenRow: a shared device’s row (#717)', () => {
  const modules = { ordering: true, reservations: true, song_requests: true }

  it('shows the three screens on the song screen too, with the song requests selected', () => {
    renderWithIntl(
      <DeviceScreenRow
        venueId="vn_demo"
        current="songs"
        rights={{ reservations: true, songs: true }}
        modules={modules}
      >
        <p>the song screen</p>
      </DeviceScreenRow>,
    )
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(3)
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('the song screen')).toBeTruthy()
  })

  it('has no row for a device with one screen (K10)', () => {
    renderWithIntl(
      <DeviceScreenRow
        venueId="vn_demo"
        current="songs"
        rights={{ reservations: false, songs: true }}
        modules={{ ordering: false, reservations: false, song_requests: true }}
      >
        <p>the song screen</p>
      </DeviceScreenRow>,
    )
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.getByText('the song screen')).toBeTruthy()
  })
})

/** A venue with all three modules on (D155, #885): the venue every section is offered at. */
const ALL_MODULES_ON = {
  roles: false,
  alerts: false,
  modules: { ...MODULES_BEFORE_THE_SWITCH, song_requests: true },
}

describe('SettingsSections: one module’s sections in the URL (D97, D156)', () => {
  const sections = {
    general: <p>general section</p>,
    hours: <p>hours section</p>,
    paying: <p>paying section</p>,
    publish: <p>publish section</p>,
    versioning: <p>versioning section</p>,
  }

  it('the venue’s own: General, Publish and Versioning with a till; General by default', () => {
    renderWithIntl(<SettingsSections hasTill module="venue" contents={sections} />)
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'General',
      'Sync and publish',
      'Versioning',
    ])
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('general section')).toBeTruthy()
  })

  it('has no Publish section without a till, and ?section=publish opens General there', () => {
    navigation.search = 'section=publish'
    renderWithIntl(<SettingsSections hasTill={false} module="venue" contents={sections} />)
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'General',
      'Versioning',
    ])
    expect(screen.getByRole('tab', { name: 'General' }).getAttribute('aria-selected')).toBe('true')
    expect(settingsSectionOf('publish', false)).toBe('general')
    expect(settingsSectionOf('publish', true)).toBe('publish')
    expect(settingsSectionOf('nonsense', true)).toBe('general')
    // Reservations are Restro's own: every venue has the section, with or without a till or a right.
    expect(settingsSectionOf('reservations', false)).toBe('reservations')
  })

  it('Ordering’s: Hours, Ordering, Paying where the POS takes cards, Alerts with its right', () => {
    navigation.pathname = '/venues/vn_demo/ordering/settings'
    renderWithIntl(
      <SettingsSections
        hasTill
        module="ordering"
        rights={{ roles: true, alerts: true, paying: true }}
        contents={sections}
      />,
    )
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Hours',
      'Ordering',
      'Paying',
      'Alerts',
    ])
    // No `?section=` is the module's first section.
    expect(screen.getByText('hours section')).toBeTruthy()
  })

  it('Reservations’ one section needs no row', () => {
    navigation.pathname = '/venues/vn_demo/reservations/settings'
    renderWithIntl(<SettingsSections hasTill module="reservations" contents={sections} />)
    expect(screen.queryByRole('tab')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('lists every section in module order, Staff, Alerts and Paying only with their right', () => {
    expect(settingsSectionsOf(true, { roles: true, alerts: true, paying: true })).toEqual([
      'general',
      'staff',
      'publish',
      'versioning',
      'hours',
      'ordering',
      'paying',
      'alerts',
      'reservations',
    ])
    expect(settingsSectionsOf(false)).toEqual([
      'general',
      'versioning',
      'hours',
      'ordering',
      'reservations',
    ])
    expect(settingsSectionsOf(true, { roles: true, alerts: false }, 'venue')).toEqual([
      'general',
      'staff',
      'publish',
      'versioning',
    ])
    expect(settingsSectionOf('staff', true)).toBe('general')
    expect(settingsSectionOf('alerts', true, { roles: false, alerts: true })).toBe('alerts')
    expect(settingsSectionOf('paying', false, { roles: true, alerts: true })).toBe('hours')
    // An unoffered section stays in its own module's Settings (critique L1).
    expect(settingsSectionOf('alerts', true)).toBe('hours')
    // Every section has a module, and each module's first section is offered to every role. Read at
    // a venue with all three modules on (#885): the assertion is unchanged, but a venue from before
    // the switch has song requests off, and an off module offers no section at all.
    for (const [module, first] of Object.entries(FIRST_SECTION_OF)) {
      expect(SETTINGS_MODULE_OF[first]).toBe(module)
      expect(settingsSectionsOf(false, ALL_MODULES_ON, module as SettingsModule)).toContain(first)
    }
  })

  // #529 put this section in the venue's own Settings while song requests had no sidebar group to
  // hang a Settings under; #885 gave the module its group, so the section is the module's (D155).
  it('offers Song requests as its module’s own section, only while the module is on (#885)', () => {
    expect(settingsSectionsOf(false, ALL_MODULES_ON, 'songs')).toEqual(['songs'])
    expect(settingsSectionsOf(false, ALL_MODULES_ON, 'venue')).toEqual(['general', 'versioning'])
    // Off: neither its own Settings nor the venue's offers it, which is what hides the screen.
    expect(settingsSectionsOf(false, { roles: false, alerts: false }, 'songs')).toEqual([])
    expect(settingsSectionsOf(false, { roles: false, alerts: false }, 'venue')).toEqual([
      'general',
      'versioning',
    ])
  })

  it('writes a choice to the URL, leaving Paying’s provider return behind', async () => {
    navigation.pathname = '/venues/vn_demo/ordering/settings'
    navigation.search = 'section=paying&connection=return'
    renderWithIntl(
      <SettingsSections
        hasTill
        module="ordering"
        rights={{ roles: false, alerts: false, paying: true }}
        contents={sections}
      />,
    )
    expect(screen.getByRole('tab', { name: 'Paying' }).getAttribute('aria-selected')).toBe('true')
    await userEvent.click(screen.getByRole('tab', { name: 'Ordering' }))
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledTimes(1))
    expect(navigation.replace).toHaveBeenCalledWith(
      '/venues/vn_demo/ordering/settings?section=ordering',
      { scroll: false },
    )
  })

  it('writes the module’s first section as no parameter, the address the page keeps', async () => {
    navigation.pathname = '/venues/vn_demo/ordering/settings'
    navigation.search = 'section=ordering'
    renderWithIntl(<SettingsSections hasTill module="ordering" contents={sections} />)
    await userEvent.click(screen.getByRole('tab', { name: 'Hours' }))
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledTimes(1))
    expect(navigation.replace).toHaveBeenCalledWith('/venues/vn_demo/ordering/settings', {
      scroll: false,
    })
  })
})

const everything = { hasTill: true, rights: { roles: true, alerts: true, paying: true } }
const nothing = { hasTill: false, rights: NO_SETTINGS_RIGHTS }
/**
 * `everything` at a venue that has song requests on (#885). The other two read the modules a venue
 * from before the switch has (`MODULES_BEFORE_THE_SWITCH`), where song requests are off.
 */
const withSongs = {
  hasTill: true,
  rights: { ...everything.rights, modules: { ...MODULES_BEFORE_THE_SWITCH, song_requests: true } },
}
const parse = (search: string) => Object.fromEntries(new URLSearchParams(search))

describe('screenAddressRedirect: one address per screen (C1, C9)', () => {
  it.each([
    // [screen, query, settings offered, where it is sent (null: left as it is)]
    ['studio', '', everything, null],
    // The Studio's own `section` is a menu section's id: a reload or a shared item link keeps it.
    ['studio', 'menu=mn_1&section=nd_9&item=nd_4', everything, null],
    ['studio', 'item=nd_4&menu=mn_1', everything, null],
    ['studio', 'menu=mn_1&view=log', everything, '/venues/vn_1/studio?menu=mn_1'],
    // The old Design subtab is the Design page, on the same menu and part (D129, D159).
    [
      'studio',
      'sub=design&menu=mn_1&part=pt_2',
      everything,
      '/venues/vn_1/design?menu=mn_1&part=pt_2',
    ],
    ['tables', '', everything, null],
    ['tables', 'view=log', everything, '/venues/vn_1/tables'],
    ['tonight', 'view=log', everything, null],
    ['tonight', 'view=log&day=2026-11-18', everything, null],
    // The line a payment's "Why" opens (#1290).
    ['tonight', 'view=log&day=2026-11-18&entry=12', everything, null],
    ['tonight', 'section=hours', everything, '/venues/vn_1/tonight'],
    ['reservations', 'view=plan&guest=gs_1', everything, null],
    ['reservations', 'menu=mn_1', everything, '/venues/vn_1/reservations'],
    ['settings', '', everything, null],
    ['settings', 'section=general', everything, '/venues/vn_1/settings'],
    ['settings', 'section=staff', everything, null],
    ['settings', 'section=staff', nothing, '/venues/vn_1/settings'],
    ['settings', 'section=nonsense', everything, '/venues/vn_1/settings'],
    ['settings', 'section=staff&view=log', everything, '/venues/vn_1/settings?section=staff'],
    // A section of another module moves to that module's Settings (D156).
    ['settings', 'section=alerts', everything, '/venues/vn_1/ordering/settings?section=alerts'],
    ['settings', 'section=hours', everything, '/venues/vn_1/ordering/settings'],
    ['ordering-settings', '', everything, null],
    ['ordering-settings', 'section=nonsense', everything, '/venues/vn_1/ordering/settings'],
    ['ordering-settings', 'section=general', everything, '/venues/vn_1/settings'],
    // Paying carried to a venue no POS serves stays in Ordering settings (critique L1).
    ['ordering-settings', 'section=paying', nothing, '/venues/vn_1/ordering/settings'],
    // The payment provider's return (#116) and refresh keep their marker on Paying alone.
    ['ordering-settings', 'section=paying&connection=return', everything, null],
    ['ordering-settings', 'connection=return', everything, '/venues/vn_1/ordering/settings'],
    ['reservations-settings', '', everything, null],
    [
      'reservations-settings',
      'section=reservations',
      everything,
      '/venues/vn_1/reservations/settings',
    ],
    // #885: the address Song requests' settings had while the section was the venue's own
    // (`/venues/<id>/settings?section=songs`, #529) reaches the module's Settings, by the same rule
    // that moves Alerts to Ordering's. At a venue with the module off the section is not offered,
    // so it opens the venue's own Settings on General, and the page's guard refuses the new screen.
    ['settings', 'section=songs', withSongs, '/venues/vn_1/songs/settings'],
    ['settings', 'section=songs', everything, '/venues/vn_1/settings'],
    ['songs-settings', '', withSongs, null],
    ['songs-settings', 'section=songs', withSongs, '/venues/vn_1/songs/settings'],
    ['songs-settings', 'section=general', withSongs, '/venues/vn_1/settings'],
    ['songs-settings', 'section=nonsense', withSongs, '/venues/vn_1/songs/settings'],
    ['design', 'menu=mn_1', everything, null],
    ['design', 'menu=mn_1&item=nd_4', everything, '/venues/vn_1/design?menu=mn_1'],
    ['tables-print', 'view=log', everything, '/venues/vn_1/tables/print'],
  ] as const)('%s ?%s → %s', (screenName, search, settings, expected) => {
    expect(screenAddressRedirect('vn_1', screenName, parse(search), settings)).toBe(expected)
  })

  it('sends every address to one it leaves as it is: one hop, never a loop', () => {
    const links = [
      ['studio', 'menu=mn_1&section=nd_9&view=log'],
      ['tables', 'view=log&day=2026-11-18'],
      ['tonight', 'section=hours&guest=gs_1'],
      ['reservations', 'menu=mn_1'],
      ['settings', 'section=paying&connection=return'],
      ['settings', 'section=alerts&view=log'],
      ['settings', 'section=staff&menu=mn_1'],
      ['ordering-settings', 'section=nonsense&connection=refresh'],
      ['ordering-settings', 'section=reservations'],
      ['reservations-settings', 'section=general'],
      ['settings', 'section=songs'],
      ['songs-settings', 'section=general&view=log'],
    ] as const
    for (const settings of [everything, nothing, withSongs]) {
      for (const [screenName, search] of links) {
        const target = canonicalScreenAddress(screenName, parse(search), settings)
        const query = Object.fromEntries(
          Object.entries(target.query).filter((entry) => typeof entry[1] === 'string'),
        ) as Record<string, string>
        expect(
          screenAddressRedirect('vn_1', target.screen, query, settings),
          `${screenName} ?${search}`,
        ).toBeNull()
      }
    }
  })

  it('keeps the role opened on Staff and roles in the address, and drops it elsewhere', () => {
    const staff = canonicalScreenAddress('settings', parse('section=staff&role=rl_1'), everything)
    expect(staff.query.role).toBe('rl_1')
    expect(
      screenAddressRedirect('vn_1', 'settings', parse('section=staff&role=rl_1'), everything),
    ).toBeNull()
    const other = canonicalScreenAddress('settings', parse('role=rl_1'), everything)
    expect(other.query.role).toBeUndefined()
  })

  it('treats a repeated parameter as not the one address', () => {
    expect(screenAddressRedirect('vn_1', 'tonight', { view: ['log', 'orders'] }, everything)).toBe(
      '/venues/vn_1/tonight',
    )
  })
})

describe('Hours follows the module that is on (D155, #461)', () => {
  const offer = (ordering: boolean, reservations: boolean) => ({
    hasTill: true,
    rights: { ...everything.rights, modules: { ordering, reservations } },
  })

  it('names the screen that shows Hours: Ordering’s, else Reservations’, else none', () => {
    expect(hoursModuleOf({ ordering: true, reservations: true })).toBe('ordering')
    expect(hoursModuleOf({ ordering: true, reservations: false })).toBe('ordering')
    expect(hoursScreenOf({ ordering: false, reservations: true })).toBe('reservations-settings')
    expect(hoursScreenOf({ ordering: false, reservations: false })).toBeNull()
  })

  it('makes Hours the first of Reservations’ sections with Ordering off', () => {
    const { rights } = offer(false, true)
    expect(settingsSectionsOf(true, rights, 'reservations')).toEqual(['hours', 'reservations'])
    expect(settingsSectionsOf(true, rights, 'ordering')).toEqual([])
    expect(firstSectionOf('reservations', rights)).toBe('hours')
    // Unchanged with Ordering on.
    expect(settingsSectionsOf(true, offer(true, true).rights, 'reservations')).toEqual([
      'reservations',
    ])
  })

  it.each([
    // [ordering, reservations, screen, query, where it is sent (null: left as it is)]
    [true, true, 'ordering-settings', '', null],
    [true, true, 'reservations-settings', 'section=hours', '/venues/vn_1/ordering/settings'],
    [false, true, 'reservations-settings', '', null],
    [false, true, 'reservations-settings', 'section=hours', '/venues/vn_1/reservations/settings'],
    [false, true, 'reservations-settings', 'section=reservations', null],
    // With neither module on, Hours is not shown: the venue's own Settings opens instead.
    [false, false, 'settings', 'section=hours', '/venues/vn_1/settings'],
  ] as const)(
    'ordering %s, reservations %s: %s?%s → %s',
    (ordering, reservations, screen, query, to) => {
      expect(
        screenAddressRedirect('vn_1', screen, parse(query), offer(ordering, reservations)),
      ).toBe(to)
    },
  )
})

describe('Ordering’s Settings opens on Ordering while no day is opened (#1137)', () => {
  const offer = (hoursOpened: boolean | undefined, ordering = true, reservations = false) => ({
    hasTill: true,
    rights: { ...everything.rights, modules: { ordering, reservations }, hoursOpened },
  })

  it('opens on Ordering with no open day, on Hours with one, on Hours when not known', () => {
    expect(settingsSectionAt('ordering', undefined, offer(false))).toBe('ordering')
    expect(settingsSectionAt('ordering', undefined, offer(true))).toBe('hours')
    expect(settingsSectionAt('ordering', undefined, offer(undefined))).toBe('hours')
  })

  it('opens Hours when it is asked for, and keeps the row’s order', () => {
    expect(settingsSectionAt('ordering', 'hours', offer(false))).toBe('hours')
    expect(settingsSectionsOf(true, offer(false).rights, 'ordering')[0]).toBe('hours')
  })

  it('leaves Reservations’ Settings alone', () => {
    const noDay = offer(false, false, true)
    expect(settingsSectionAt('reservations', undefined, noDay)).toBe('hours')
    expect(firstSectionOf('reservations', noDay.rights)).toBe('hours')
    const both = offer(false, true, true)
    expect(settingsSectionAt('reservations', undefined, both)).toBe('reservations')
  })

  it.each([
    // [hoursOpened, query, address query]
    [false, '', {}],
    [false, 'section=hours', { section: 'hours' }],
    [false, 'section=ordering', {}],
    [true, '', {}],
    [true, 'section=hours', {}],
    [true, 'section=ordering', { section: 'ordering' }],
  ] as const)(
    'no open day %s, ?%s: one canonical address that round-trips',
    (hoursOpened, query, written) => {
      const target = canonicalScreenAddress('ordering-settings', parse(query), offer(hoursOpened))
      expect(target.screen).toBe('ordering-settings')
      expect(target.query.section).toBe((written as { section?: string }).section)
      const again = new URLSearchParams(
        Object.entries(target.query).filter((e): e is [string, string] => typeof e[1] === 'string'),
      ).toString()
      expect(
        screenAddressRedirect('vn_1', 'ordering-settings', parse(again), offer(hoursOpened)),
      ).toBeNull()
    },
  )

  it('links to Hours by name only where it is not the default', () => {
    expect(hoursQueryOf({ ordering: true, reservations: false }, false)).toEqual({
      section: 'hours',
      connection: undefined,
    })
    expect(hoursQueryOf({ ordering: true, reservations: true }, true).section).toBeUndefined()
    expect(hoursQueryOf({ ordering: false, reservations: true }, false).section).toBeUndefined()
  })

  it('leads an old Hours link to Hours with no open day', () => {
    const address = legacyVenueAddress(
      parse('tab=settings&section=hours'),
      { ordering: true, reservations: false },
      false,
    )
    expect(address.screen).toBe('ordering-settings')
    expect(address.query.section).toBe('hours')
    const ordering = legacyVenueAddress(
      parse('tab=settings&section=ordering'),
      { ordering: true, reservations: false },
      false,
    )
    expect(ordering.query.section).toBeUndefined()
  })

  it('sends the explicit and the default address to the same screen', () => {
    // The bare address stays; ?section=ordering is the default and is written bare.
    expect(
      screenAddressRedirect('vn_1', 'ordering-settings', parse('section=ordering'), offer(false)),
    ).toBe('/venues/vn_1/ordering/settings')
    expect(
      screenAddressRedirect('vn_1', 'ordering-settings', parse('section=hours'), offer(false)),
    ).toBeNull()
  })
})

describe('legacyVenueAddress: an old ?tab= link leads to the screen it meant (#460)', () => {
  it.each([
    ['', 'studio', {}],
    ['menu=mn_1', 'studio', { menu: 'mn_1' }],
    [
      'tab=studio&menu=mn_1&section=nd_9&item=nd_4&view=log',
      'studio',
      {
        menu: 'mn_1',
        section: 'nd_9',
        item: 'nd_4',
      },
    ],
    ['tab=composer&menu=mn_1', 'studio', { menu: 'mn_1' }],
    ['tab=composer&sub=structure', 'studio', { sub: 'structure' }],
    // The Design subtab and the old Design tab are the Design page (D129).
    ['tab=studio&sub=design&menu=mn_1&part=pt_2', 'design', { menu: 'mn_1', part: 'pt_2' }],
    ['tab=design&menu=mn_1', 'design', { menu: 'mn_1' }],
    ['tab=tables&view=log', 'tables', {}],
    ['tab=tonight&view=log&day=2026-11-18', 'tonight', { view: 'log', day: '2026-11-18' }],
    // The screen's guard decides who may open Reservations; the address names it.
    ['tab=reservations&view=guests&guest=gs_1', 'reservations', { view: 'guests', guest: 'gs_1' }],
    ['tab=settings', 'settings', {}],
    ['tab=settings&section=staff', 'settings', { section: 'staff' }],
    ['tab=settings&section=hours', 'ordering-settings', {}],
    ['tab=settings&section=alerts', 'ordering-settings', { section: 'alerts' }],
    [
      'tab=settings&section=paying&connection=return',
      'ordering-settings',
      {
        section: 'paying',
        connection: 'return',
      },
    ],
    ['tab=settings&section=reservations', 'reservations-settings', {}],
    ['tab=settings&section=nonsense', 'settings', {}],
    ['tab=integration', 'settings', {}],
    ['tab=publishing', 'settings', { section: 'publish' }],
    ['tab=nonsense&item=nd_4', 'studio', { item: 'nd_4' }],
  ] as const)('?%s → %s %j', (search, screenName, query) => {
    const address = legacyVenueAddress(parse(search))
    expect(address.screen).toBe(screenName)
    const written = Object.fromEntries(
      Object.entries(address.query).filter((entry) => typeof entry[1] === 'string'),
    )
    expect(written).toEqual(query)
  })

  // An old Hours link lands on the Hours that exists (D155, #461), never on an off module's 404.
  it.each([
    [true, true, 'ordering-settings', {}],
    [true, false, 'ordering-settings', {}],
    [false, true, 'reservations-settings', {}],
    [false, false, 'settings', {}],
  ] as const)(
    '?tab=settings&section=hours with Ordering %s and Reservations %s → %s %j',
    (ordering, reservations, screenName, query) => {
      const address = legacyVenueAddress(parse('tab=settings&section=hours'), {
        ordering,
        reservations,
      })
      expect(address.screen).toBe(screenName)
      expect(address.screen).toBe(hoursScreenOf({ ordering, reservations }) ?? 'settings')
      const written = Object.fromEntries(
        Object.entries(address.query).filter((entry) => typeof entry[1] === 'string'),
      )
      expect(written).toEqual(query)
    },
  )

  it('keeps Reservations’ own section a section once Hours leads its Settings', () => {
    const address = legacyVenueAddress(parse('tab=settings&section=reservations'), {
      ordering: false,
      reservations: true,
    })
    expect(address).toEqual({
      screen: 'reservations-settings',
      query: { section: 'reservations', connection: undefined },
    })
  })
})
