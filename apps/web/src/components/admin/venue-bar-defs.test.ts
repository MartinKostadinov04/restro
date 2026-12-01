// The phone's bottom bar (#464): which destinations a person is shown at a venue. The rule is
// the page guard's (`venueScreensOf`, D157) with the bar's own cut on top, so each row builds the
// viewer the guard would see and reads the bar from the screens it opens.
import { MODULES_BEFORE_THE_SWITCH, type VenueModules } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { type VenueViewer, venueScreensOf } from '@/server/venue-screen-rules'

import { MAX_BEFORE_MORE, venueBarOf } from './venue-bar-defs'

const OWNER: VenueViewer = {
  sharedDevice: false,
  venueRole: true,
  staffOnly: false,
  reservations: true,
  songs: false,
  songsOnly: false,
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
      // What the bar lacks: Tables & QR, Design and every Settings (K7, K17).
      more: ['tables', 'design', 'settings-ordering', 'settings-reservations', 'settings-venue'],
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
      more: ['tables', 'design', 'settings-venue'],
    })
  })

  it('an off module takes its Settings from More too', () => {
    expect(shown({ ...OWNER, modules: modules({ ordering: true }) })?.more).toEqual([
      'tables',
      'design',
      'settings-ordering',
      'settings-venue',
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
      ['reservations', 'tonight', 'tables', 'studio', 'design', 'settings'],
      ['reservations', 'tonight', 'tables', 'studio', 'design'],
    )
    expect(bar?.bar).toHaveLength(MAX_BEFORE_MORE)
    expect(bar?.bar.map((entry) => entry.key)).toEqual([
      'reservations',
      'tonight',
      'tables',
      'studio',
    ])
    // Design is listed once, though it is both in the overflow and in More's own list.
    expect(bar?.more.map((entry) => entry.key)).toEqual(['design', 'settings-venue'])
  })
})

describe('who is shown a bar', () => {
  it('a staff-only sign-in with both modules: Reservations and Tonight, nothing in More (D157)', () => {
    expect(shown({ ...OWNER, staffOnly: true })).toEqual({
      bar: ['reservations', 'tonight'],
      more: [],
    })
  })

  it('a staff-only sign-in with one service screen: no bar', () => {
    expect(shown({ ...OWNER, staffOnly: true, reservations: false })).toBeNull()
    expect(shown({ ...OWNER, staffOnly: true, modules: modules({ ordering: true }) })).toBeNull()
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
      reservations: false,
      songs: true,
      songsOnly: true,
      modules: modules({ song_requests: true }),
    }
    expect(venueScreensOf(dj)).toEqual(['songs'])
    expect(shown(dj)).toBeNull()
  })

  it('no role at the venue: no bar', () => {
    expect(shown({ ...OWNER, venueRole: false })).toBeNull()
  })
})
