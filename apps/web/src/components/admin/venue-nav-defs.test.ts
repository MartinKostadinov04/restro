// The venue sidebar's entries (D161, D156): which a person is shown, where each goes, and which is
// open for an address. The page decides again; these tables are the sidebar's half.
import { MODULES_BEFORE_THE_SWITCH, type VenueModules, venueScreenOfPath } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  isVenueEntryOpen,
  VENUE_NAV_GROUPS,
  venueEntryHref,
  venueNavGroupsOf,
} from './venue-nav-defs'
import { FIRST_SECTION_OF, settingsModuleOfScreen, settingsSectionsOf } from './workspace-tab-defs'

const keysOf = (reservations: boolean, modules: VenueModules = MODULES_BEFORE_THE_SWITCH) =>
  venueNavGroupsOf({ reservations, modules }).map((group) => [
    group.key,
    group.entries.map((entry) => entry.key),
  ])

const ALL = VENUE_NAV_GROUPS.flatMap((group) => group.entries)
const byKey = (key: string) => {
  const found = ALL.find((entry) => entry.key === key)
  if (!found) throw new Error(key)
  return found
}

describe('who is shown which entry', () => {
  // Owner, admin, a manager and a door host hold `reservations.tonight`; a waiter and a member
  // without it do not (D141). Everything else is shown to every role beyond staff, read-only where
  // the role lacks the right; what a staff-only sign-in is shown is the next rows' (D157).
  it.each([
    ['owner, admin, manager, door host', true],
    ['waiter, member without reservations.tonight', false],
  ])('%s', (_who, reservations) => {
    expect(keysOf(reservations)).toEqual([
      ['menu', ['studio', 'tables']],
      ['ordering', ['tonight', 'settings-ordering']],
      [
        'reservations',
        reservations ? ['reservations', 'settings-reservations'] : ['settings-reservations'],
      ],
      ['venue', ['settings-venue']],
    ])
  })

  // D155, #461: a module the venue switched off loses its whole group, its Settings included; the
  // menu and the venue's own group stay whatever the switch.
  it.each([
    [{ ordering: false, reservations: true }, ['menu', 'reservations', 'venue']],
    [{ ordering: true, reservations: false }, ['menu', 'ordering', 'venue']],
    [{ ordering: false, reservations: false }, ['menu', 'venue']],
  ])('modules %j → groups %j', (switched, groups) => {
    const modules = { ...switched, song_requests: false }
    expect(keysOf(true, modules).map(([key]) => key)).toEqual(groups)
  })

  // D157, #463: the sidebar lists only the screens the guard opens (`venueScreensOf`). A
  // staff-only sign-in is shown its service screens and no Settings; no screen, no group.
  it('a staff-only sign-in is shown Tonight and Reservations, nothing else', () => {
    const groups = venueNavGroupsOf({
      reservations: true,
      modules: MODULES_BEFORE_THE_SWITCH,
      screens: ['tonight', 'reservations'],
    })
    expect(groups.map((group) => [group.key, group.entries.map((entry) => entry.key)])).toEqual([
      ['ordering', ['tonight']],
      ['reservations', ['reservations']],
    ])
  })

  it('a person who opens no screen is shown no group', () => {
    expect(
      venueNavGroupsOf({ reservations: false, modules: MODULES_BEFORE_THE_SWITCH, screens: [] }),
    ).toEqual([])
  })

  it('never has more than seven entries for a venue', () => {
    expect(ALL).toHaveLength(7)
  })
})

describe('where each entry goes', () => {
  it.each([
    ['studio', '/venues/vn_1/studio'],
    ['tables', '/venues/vn_1/tables'],
    ['tonight', '/venues/vn_1/tonight'],
    ['reservations', '/venues/vn_1/reservations'],
    ['settings-ordering', '/venues/vn_1/ordering/settings'],
    ['settings-reservations', '/venues/vn_1/reservations/settings'],
    ['settings-venue', '/venues/vn_1/settings'],
  ])('%s → %s', (key, href) => {
    expect(venueEntryHref('vn_1', byKey(key))).toBe(href)
  })

  it('opens each Settings on its module’s first section, one every role is offered', () => {
    for (const entry of ALL) {
      const module = settingsModuleOfScreen(entry.screen)
      if (module === null) continue
      expect(new URL(venueEntryHref('vn_1', entry), 'https://x').search).toBe('')
      expect(settingsSectionsOf(false, undefined, module)).toContain(FIRST_SECTION_OF[module])
    }
  })
})

describe('which entry is open', () => {
  const openFor = (pathname: string) =>
    ALL.filter((entry) => isVenueEntryOpen(entry, venueScreenOfPath(pathname)?.screen ?? null)).map(
      (entry) => entry.key,
    )

  it.each([
    // The venue's own address draws no screen (it sends on), so nothing is marked open.
    ['/venues/vn_1', []],
    ['/venues/vn_1/studio', ['studio']],
    ['/venues/vn_1/tables', ['tables']],
    ['/venues/vn_1/tables/print', []],
    ['/venues/vn_1/tonight', ['tonight']],
    ['/venues/vn_1/reservations', ['reservations']],
    ['/venues/vn_1/settings', ['settings-venue']],
    ['/venues/vn_1/ordering/settings', ['settings-ordering']],
    ['/venues/vn_1/reservations/settings', ['settings-reservations']],
    ['/venues/vn_1/nonsense', []],
  ])('%s → %j', (pathname, open) => {
    expect(openFor(pathname)).toEqual(open)
  })
})
