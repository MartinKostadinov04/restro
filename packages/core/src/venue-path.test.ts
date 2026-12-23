import { describe, expect, it } from 'vitest'

import {
  songsOffPath,
  VENUE_SCREEN_PATHS,
  VENUE_SCREENS,
  venuePath,
  venueScreenOfPath,
} from './venue-path'

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

describe('venuePath', () => {
  it("is the venue's own address without a screen", () => {
    expect(venuePath(VENUE)).toBe(`/venues/${VENUE}`)
  })

  it('gives every screen a path of its own', () => {
    expect(venuePath(VENUE, 'studio')).toBe(`/venues/${VENUE}/studio`)
    expect(venuePath(VENUE, 'tables')).toBe(`/venues/${VENUE}/tables`)
    expect(venuePath(VENUE, 'tonight')).toBe(`/venues/${VENUE}/tonight`)
    expect(venuePath(VENUE, 'reservations')).toBe(`/venues/${VENUE}/reservations`)
    expect(venuePath(VENUE, 'ordering-settings')).toBe(`/venues/${VENUE}/ordering/settings`)
    expect(venuePath(VENUE, 'reservations-settings')).toBe(`/venues/${VENUE}/reservations/settings`)
    expect(venuePath(VENUE, 'songs')).toBe(`/venues/${VENUE}/songs`)
    expect(venuePath(VENUE, 'songs-settings')).toBe(`/venues/${VENUE}/songs/settings`)
    expect(venuePath(VENUE, 'settings')).toBe(`/venues/${VENUE}/settings`)
    expect(venuePath(VENUE, 'design')).toBe(`/venues/${VENUE}/design`)
    expect(venuePath(VENUE, 'tables-print')).toBe(`/venues/${VENUE}/tables/print`)
  })

  it('writes the query in the order given and leaves out missing values', () => {
    expect(venuePath(VENUE, 'tonight', { view: 'log', day: undefined })).toBe(
      `/venues/${VENUE}/tonight?view=log`,
    )
    expect(venuePath(VENUE, 'settings', { section: 'staff', connection: null })).toBe(
      `/venues/${VENUE}/settings?section=staff`,
    )
    expect(venuePath(VENUE, 'reservations', { view: 'guests', guest: 'gs_1 2' })).toBe(
      `/venues/${VENUE}/reservations?view=guests&guest=gs_1+2`,
    )
  })

  it('adds the fragment last', () => {
    expect(venuePath(VENUE, 'settings', { section: 'general' }, 'menu-source')).toBe(
      `/venues/${VENUE}/settings?section=general#menu-source`,
    )
    expect(venuePath(VENUE, 'ordering-settings', {}, 'ord-legal')).toBe(
      `/venues/${VENUE}/ordering/settings#ord-legal`,
    )
  })

  it('escapes an id that is not one of ours rather than leave the venue', () => {
    expect(venuePath('../settings', 'studio')).toBe('/venues/..%2Fsettings/studio')
  })
})

describe('songsOffPath', () => {
  it('is a page of its own under the DJ’s screen, and no screen (#1265)', () => {
    expect(songsOffPath(VENUE)).toBe(`/venues/${VENUE}/songs/off`)
    expect(venueScreenOfPath(songsOffPath(VENUE))).toBeNull()
  })

  it('escapes the id as venuePath does', () => {
    expect(songsOffPath('../settings')).toBe('/venues/..%2Fsettings/songs/off')
  })
})

describe('venueScreenOfPath', () => {
  it('reads back every screen venuePath writes', () => {
    for (const screen of VENUE_SCREENS) {
      expect(venueScreenOfPath(venuePath(VENUE, screen))).toEqual({ venueId: VENUE, screen })
    }
    expect(Object.keys(VENUE_SCREEN_PATHS)).toEqual(VENUE_SCREENS)
  })

  it("reads the venue's own address as no screen", () => {
    expect(venueScreenOfPath(`/venues/${VENUE}`)).toEqual({ venueId: VENUE, screen: null })
    expect(venueScreenOfPath(`/venues/${VENUE}/`)).toEqual({ venueId: VENUE, screen: null })
  })

  it('is null off a venue or on a path that is no screen', () => {
    expect(venueScreenOfPath('/venues')).toBeNull()
    expect(venueScreenOfPath('/settings/general')).toBeNull()
    expect(venueScreenOfPath(`/venues/${VENUE}/design/frame`)).toBeNull()
    expect(venueScreenOfPath(`/venues/${VENUE}/nowhere`)).toBeNull()
  })
})
