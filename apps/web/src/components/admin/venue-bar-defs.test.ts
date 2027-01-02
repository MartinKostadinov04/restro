// The phone's bottom bar (#464): which destinations a person is shown at a venue. The rule is
// the page guard's (`venueScreensOf`, D157) with the bar's own cut on top, so each row builds the
// viewer the guard would see and reads the bar from the screens it opens.
import { MODULES_BEFORE_THE_SWITCH, type VenueModules, type VenueScreen } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  SETTINGS_SEES,
  type SettingsScreenWithSees,
  type VenueViewer,
  venueScreensOf,
} from '@/server/venue-screen-rules'

import { MAX_BEFORE_MORE, songsOfferedBy, venueBarOf } from './venue-bar-defs'
import { sharedDeviceTabsOf } from './workspace-tab-defs'

/** Every Settings screen, and what somebody who works the night alone has beside it: nothing. */
const ALL_SETTINGS: ReadonlySet<SettingsScreenWithSees> = new Set(
  Object.keys(SETTINGS_SEES) as SettingsScreenWithSees[],
)
const SERVICE = {
  menu: false,
  design: false,
  tables: false,
  settings: new Set<SettingsScreenWithSees>(),
} as const
const OWNER: VenueViewer = {
  sharedDevice: false,
  venueRole: true,
  menu: true,
  design: true,
  tables: true,
  tonight: true,
  reservations: true,
  songs: false,
  settings: ALL_SETTINGS,
  songsHeld: false,
  modules: MODULES_BEFORE_THE_SWITCH,
}
const modules = (on: Partial<VenueModules>): VenueModules => ({
  ...MODULES_BEFORE_THE_SWITCH,
  ordering: false,
  reservations: false,
  ...on,
})

/** The bar's keys, then More's; null when there is no bar. */
function shown(viewer: VenueViewer) {
  const bar = venueBarOf(venueScreensOf(viewer))
  return bar === null
    ? null
    : { bar: bar.bar.map((entry) => entry.key), more: bar.more.map((entry) => entry.key) }
}

describe('what the bar shows', () => {
  it('an owner with both modules on: Reservations, Tonight, Studio, then More', () => {
    expect(shown(OWNER)).toEqual({
      bar: ['reservations', 'tonight', 'studio'],
      // What the bar lacks: Table manager and every Settings. Design is a view of the Studio,
      // reached from the Studio itself (D217).
      more: ['tables', 'settings-venue', 'settings-ordering', 'settings-reservations'],
    })
  })

  it('the Studio moves along as the modules switch on (K19)', () => {
    expect(shown({ ...OWNER, modules: modules({ ordering: true }) })?.bar).toEqual([
      'tonight',
      'studio',
    ])
    expect(shown({ ...OWNER, modules: modules({ reservations: true }) })?.bar).toEqual([
      'reservations',
      'studio',
    ])
    // Neither on: the Studio alone on the bar, with More beside it, so still a bar of two.
    expect(shown({ ...OWNER, modules: modules({}) })).toEqual({
      bar: ['studio'],
      more: ['tables', 'settings-venue'],
    })
  })

  it('an off module takes its Settings from More too', () => {
    expect(shown({ ...OWNER, modules: modules({ ordering: true }) })?.more).toEqual([
      'tables',
      'settings-venue',
      'settings-ordering',
    ])
  })

  it('the DJ’s song requests sit after Tonight and before the Studio (#526)', () => {
    const songs = {
      ...OWNER,
      songs: true,
      modules: modules({ ordering: true, song_requests: true }),
    }
    expect(shown({ ...songs, reservations: false })?.bar).toEqual(['tonight', 'songs', 'studio'])
    expect(shown({ ...songs, modules: { ...songs.modules, reservations: true } })?.bar).toEqual([
      'reservations',
      'tonight',
      'songs',
      'studio',
    ])
  })

  // #885 gave song requests their own Settings, which the bar lacks like every module's (K17).
  it('lacks the song requests’ Settings, listed after the other two', () => {
    const songs = {
      ...OWNER,
      songs: true,
      modules: modules({ ordering: true, reservations: true, song_requests: true }),
    }
    expect(shown(songs)).toEqual({
      bar: ['reservations', 'tonight', 'songs', 'studio'],
      more: [
        'tables',
        'settings-venue',
        'settings-ordering',
        'settings-reservations',
        'settings-songs',
      ],
    })
  })

  it('a role without the song queue has no song requests on the bar', () => {
    const on = modules({ ordering: true, song_requests: true })
    expect(shown({ ...OWNER, modules: on })?.bar).toEqual(['tonight', 'studio'])
  })

  it('a role without reservations.tonight has no Reservations on the bar (D141)', () => {
    expect(shown({ ...OWNER, reservations: false })?.bar).toEqual(['tonight', 'studio'])
  })
})

describe('how many destinations make a bar (K10)', () => {
  it('none: no bar', () => {
    expect(venueBarOf([])).toBeNull()
  })

  it('one: no bar, whichever it is', () => {
    expect(venueBarOf(['tonight'])).toBeNull()
    expect(venueBarOf(['studio'])).toBeNull()
    expect(venueBarOf(['settings'])).toBeNull()
  })

  it('two: a bar of two', () => {
    const bar = venueBarOf(['reservations', 'tonight'])
    expect(bar?.bar.map((entry) => entry.key)).toEqual(['reservations', 'tonight'])
    expect(bar?.more).toEqual([])
    // More counts as a destination: a place and a Settings to reach are two.
    expect(venueBarOf(['studio', 'settings'])?.more.map((entry) => entry.key)).toEqual([
      'settings-venue',
    ])
  })

  it('five: four on the bar, and what does not fit leads More', () => {
    const bar = venueBarOf(
      ['reservations', 'tonight', 'tables', 'studio', 'songs', 'settings'],
      ['reservations', 'tonight', 'tables', 'studio', 'songs'],
    )
    expect(bar?.bar).toHaveLength(MAX_BEFORE_MORE)
    expect(bar?.bar.map((entry) => entry.key)).toEqual([
      'reservations',
      'tonight',
      'tables',
      'studio',
    ])
    // What did not fit comes first, and is listed once.
    expect(bar?.more.map((entry) => entry.key)).toEqual(['songs', 'settings-venue'])
  })
})

describe('who is shown a bar', () => {
  it('a staff-only sign-in with both modules: Reservations and Tonight, nothing in More (D157)', () => {
    expect(shown({ ...OWNER, ...SERVICE })).toEqual({
      bar: ['reservations', 'tonight'],
      more: [],
    })
  })

  it('a staff-only sign-in with one service screen: no bar', () => {
    expect(shown({ ...OWNER, ...SERVICE, reservations: false })).toBeNull()
    expect(shown({ ...OWNER, ...SERVICE, modules: modules({ ordering: true }) })).toBeNull()
  })

  it('a shared device’s screens are the same two; the layout leaves them to the device’s own row', () => {
    expect(shown({ ...OWNER, sharedDevice: true })).toEqual({
      bar: ['reservations', 'tonight'],
      more: [],
    })
  })

  it('a DJ-only sign-in opens one screen, so it has no bar (#526)', () => {
    const dj = {
      ...OWNER,
      ...SERVICE,
      tonight: false,
      reservations: false,
      songs: true,
      songsHeld: true,
      modules: modules({ song_requests: true }),
    }
    expect(venueScreensOf(dj)).toEqual(['songs'])
    expect(shown(dj)).toBeNull()
  })

  it('no role at the venue: no bar', () => {
    expect(shown({ ...OWNER, venueRole: false })).toBeNull()
  })
})

describe('who already offers the song requests where Tonight links to them (#717)', () => {
  const SONG_MODULES = modules({ ordering: true, reservations: true, song_requests: true })
  const offeredTo = (viewer: VenueViewer, order?: readonly VenueScreen[]) =>
    songsOfferedBy(
      {
        sharedDevice: viewer.sharedDevice,
        deviceTabs: sharedDeviceTabsOf(
          {
            tonight: viewer.tonight,
            reservations: viewer.reservations,
            songs: viewer.songs,
          },
          viewer.modules,
        ),
        screens: venueScreensOf(viewer),
      },
      order,
    )
  const SONG_OWNER: VenueViewer = { ...OWNER, songs: true, modules: SONG_MODULES }
  const DEVICE: VenueViewer = { ...SONG_OWNER, sharedDevice: true }

  it('a person whose bar holds the songs: the bar offers them', () => {
    expect(offeredTo(SONG_OWNER)).toBe('bar')
  })

  it('where a fifth bar screen puts the songs under More: nothing offers them, so the link stays', () => {
    const longer: readonly VenueScreen[] = ['reservations', 'tonight', 'tables', 'studio', 'songs']
    expect(offeredTo(SONG_OWNER, longer)).toBeNull()
  })

  it('a person with no bar at all: nothing offers them', () => {
    expect(offeredTo({ ...SONG_OWNER, venueRole: false })).toBeNull()
  })

  it('a shared device with a second screen: the row offers them', () => {
    expect(offeredTo(DEVICE)).toBe('row')
  })

  it('a shared device whose account lacks the key: nothing offers them', () => {
    expect(offeredTo({ ...DEVICE, songs: false })).toBeNull()
  })

  it('a shared device with the songs alone: no row (K10), so nothing offers them', () => {
    const alone = { ...DEVICE, reservations: false, modules: modules({ song_requests: true }) }
    expect(offeredTo(alone)).toBeNull()
  })

  it('a shared device of a venue with the module off: nothing offers them', () => {
    const off = { ...DEVICE, modules: modules({ ordering: true, reservations: true }) }
    expect(offeredTo(off)).toBeNull()
  })
})
