// The venue side menu's entries (D161, D217, D156): which a person is shown, where each goes, and which is
// open for an address. The page decides again; these tables are the sidebar's half.
import {
  MODULES_BEFORE_THE_SWITCH,
  VENUE_SCREENS,
  type VenueModules,
  venueScreenOfPath,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  isVenueEntryOpen,
  VENUE_NAV_PLACES,
  VENUE_NAV_SETTINGS,
  venueEntryHref,
  venueNavOf,
} from './venue-nav-defs'
import {
  FIRST_SECTION_OF,
  NO_SETTINGS_RIGHTS,
  settingsModuleOfScreen,
  settingsSectionsOf,
} from './workspace-tab-defs'

const keys = (entries: readonly { key: string }[]) => entries.map((entry) => entry.key)
/** The places, group by group, then what "Settings" lists for the venue. */
const shownTo = (viewer: Parameters<typeof venueNavOf>[0]) => {
  const menu = venueNavOf(viewer)
  return { places: menu.places.map(keys), settings: keys(menu.settings) }
}
const keysOf = (reservations: boolean, modules: VenueModules = MODULES_BEFORE_THE_SWITCH) =>
  shownTo({ reservations, modules })

const ALL = [...VENUE_NAV_PLACES.flat(), ...VENUE_NAV_SETTINGS]
/** The song requests module's entries (#885). */
const songKeys = (menu: ReturnType<typeof shownTo>) =>
  [...menu.places.flat(), ...menu.settings].filter((key) => key.includes('songs'))
/** Every screen but the DJ's: a member whose role does not hold `songs.queue` (D171). */
const WITHOUT_SONGS = VENUE_SCREENS.filter((screen) => screen !== 'songs')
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
    expect(keysOf(reservations)).toEqual({
      places: [['studio', 'tables'], reservations ? ['tonight', 'reservations'] : ['tonight']],
      settings: ['settings-venue', 'settings-ordering', 'settings-reservations'],
    })
  })

  // D155, #461: a module the venue switched off loses its entries, its Settings included; the
  // menu's places and the venue's own Settings stay whatever the switch. Song requests are the
  // third module (#885): off is the default a venue from before the switch reads with, so it is
  // listed only where the venue turned it on, and never for being a venue that merely has a DJ.
  it.each([
    [
      { ordering: false, reservations: true, song_requests: false },
      [['reservations']],
      ['settings-venue', 'settings-reservations'],
    ],
    [
      { ordering: true, reservations: false, song_requests: false },
      [['tonight']],
      ['settings-venue', 'settings-ordering'],
    ],
    [{ ordering: false, reservations: false, song_requests: false }, [], ['settings-venue']],
    [
      { ordering: true, reservations: true, song_requests: true },
      [['tonight', 'reservations', 'songs']],
      ['settings-venue', 'settings-ordering', 'settings-reservations', 'settings-songs'],
    ],
    [
      { ordering: false, reservations: false, song_requests: true },
      [['songs']],
      ['settings-venue', 'settings-songs'],
    ],
  ])('modules %j', (modules, evening, settings) => {
    expect(keysOf(true, modules)).toEqual({
      places: [['studio', 'tables'], ...evening],
      settings,
    })
  })

  // D171, D157: the queue screen is `songs.queue`'s, and the menu lists only the screens the
  // guard opens. An owner holds every right, so both entries are theirs; a member without the
  // queue keeps the module's Settings and loses the DJ's screen, as a waiter does with
  // Reservations; a DJ-only sign-in opens that one screen and no other, its Settings included,
  // because the prices are settings-class (D171).
  it.each([
    ['an owner or a member holding songs.queue', VENUE_SCREENS, ['songs', 'settings-songs']],
    ['a member without songs.queue', WITHOUT_SONGS, ['settings-songs']],
    ['a DJ-only sign-in', ['songs'] as const, ['songs']],
  ])('%s', (_who, screens, entries) => {
    const menu = shownTo({
      reservations: true,
      modules: { ordering: true, reservations: true, song_requests: true },
      screens,
    })
    expect(songKeys(menu)).toEqual(entries)
  })

  // D157, #463: the menu lists only the screens the guard opens (`venueScreensOf`). A staff-only
  // sign-in is shown its service screens and no Settings; no screen, no group.
  it('a staff-only sign-in is shown Tonight and Reservations, nothing else', () => {
    expect(
      shownTo({
        reservations: true,
        modules: MODULES_BEFORE_THE_SWITCH,
        screens: ['tonight', 'reservations'],
      }),
    ).toEqual({ places: [['tonight', 'reservations']], settings: [] })
  })

  it('a person who opens no screen is shown no entry', () => {
    expect(
      shownTo({ reservations: false, modules: MODULES_BEFORE_THE_SWITCH, screens: [] }),
    ).toEqual({ places: [], settings: [] })
  })

  // Seven until #885 gave song requests its screen's entry and its own Settings (D155: a module
  // owns both). No venue is shown all of them: the count is what the menu may hold.
  it('never has more than nine entries for a venue', () => {
    expect(ALL).toHaveLength(9)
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
    ['songs', '/venues/vn_1/songs'],
    ['settings-songs', '/venues/vn_1/songs/settings'],
    ['settings-venue', '/venues/vn_1/settings'],
  ])('%s → %s', (key, href) => {
    expect(venueEntryHref('vn_1', byKey(key))).toBe(href)
  })

  // The assertion is unchanged; only the venue it is read at is. It used to take the modules a
  // venue from before the switch has (`MODULES_BEFORE_THE_SWITCH`, where `song_requests` is
  // false), which would say nothing about the third module's Settings. A venue with all three on
  // is the venue every one of these entries is drawn at, so the check now covers three where it
  // covered two: wherever a module's Settings is in the menu, its first section is offered to
  // every role, and the entry opens it with nothing in the query.
  const ALL_MODULES_ON = { modules: { ...MODULES_BEFORE_THE_SWITCH, song_requests: true } }

  it('opens each Settings on its module’s first section, one every role is offered', () => {
    for (const entry of ALL) {
      const module = settingsModuleOfScreen(entry.screen)
      if (module === null) continue
      expect(new URL(venueEntryHref('vn_1', entry), 'https://x').search).toBe('')
      expect(
        settingsSectionsOf(false, { ...NO_SETTINGS_RIGHTS, ...ALL_MODULES_ON }, module),
      ).toContain(FIRST_SECTION_OF[module])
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
    // Views of the Studio, which have no entry of their own (D129, D208).
    ['/venues/vn_1/design', ['studio']],
    ['/venues/vn_1/studio/fill', ['studio']],
    ['/venues/vn_1/tonight', ['tonight']],
    ['/venues/vn_1/reservations', ['reservations']],
    ['/venues/vn_1/settings', ['settings-venue']],
    ['/venues/vn_1/ordering/settings', ['settings-ordering']],
    ['/venues/vn_1/reservations/settings', ['settings-reservations']],
    ['/venues/vn_1/songs', ['songs']],
    ['/venues/vn_1/songs/settings', ['settings-songs']],
    ['/venues/vn_1/nonsense', []],
  ])('%s → %j', (pathname, open) => {
    expect(openFor(pathname)).toEqual(open)
  })
})

describe('Publish and Versioning', () => {
  it('are listed only for somebody who sees publishing', () => {
    const listed = (versions: boolean) =>
      settingsSectionsOf(true, { ...NO_SETTINGS_RIGHTS, versions }, 'venue')
    expect(listed(true)).toEqual(['general', 'publish', 'versioning'])
    expect(listed(false)).toEqual(['general'])
  })
})
