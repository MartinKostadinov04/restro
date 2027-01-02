// A role made on the roles page may hold any one group of permissions and nothing else (D212). Each
// group alone opens the screen it is for, and a role that holds no screen's permission is told there
// is nothing to open rather than sent to one that refuses it.
import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type VenueScreen,
  withNeeds,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  SETTINGS_SEES,
  type SettingsScreenWithSees,
  type VenueViewer,
  venueScreenAnswer,
  venueScreensOf,
} from './venue-screen-rules'

/** As `venueViewerOf` reads it, every module on. */
function viewerWith(keys: readonly PermissionKey[]): VenueViewer {
  const has = (key: PermissionKey) => keys.includes(key)
  return {
    sharedDevice: false,
    venueRole: keys.length > 0,
    settings: new Set(
      (Object.keys(SETTINGS_SEES) as SettingsScreenWithSees[]).filter((screen) =>
        SETTINGS_SEES[screen].some(has),
      ),
    ),
    songsHeld: has('songs.see'),
    menu: has('menu.see'),
    design: has('menu.see') && has('design.see'),
    tables: has('tables.see'),
    tonight: has('tonight.see'),
    reservations: has('bookings.see') || has('guests.see'),
    songs: has('songs.see'),
    modules: { ordering: true, reservations: true, song_requests: true },
  }
}

const groups = new Map<string, PermissionKey[]>()
for (const key of PERMISSION_KEYS) {
  const { place, area, group } = PERMISSION_LIST[key]
  if (place === 'venue')
    groups.set(`${area}/${group}`, [...(groups.get(`${area}/${group}`) ?? []), key])
}

/** The screen each permission to see one opens, by itself. */
const OPENS: Partial<Record<PermissionKey, VenueScreen>> = {
  'menu.see': 'studio',
  'tables.see': 'tables',
  'tonight.see': 'tonight',
  'bookings.see': 'reservations',
  'guests.see': 'reservations',
  'songs.see': 'songs',
}

/** The groups with no screen of their own: the night's money records are read from Tonight. */
const NO_SCREEN = new Set(['money/records'])

describe('a role that holds one group of permissions alone', () => {
  it.each([...groups])('%s opens the screens it is for, and no other way in', (group, own) => {
    const keys = withNeeds(own)
    const viewer = viewerWith(keys)
    const screens = venueScreensOf(viewer)
    for (const [key, screen] of Object.entries(OPENS)) {
      if (!keys.some((held) => held === key) || screen === undefined) continue
      expect(screens).toContain(screen)
      expect(venueScreenAnswer(screen, viewer)).toEqual({ kind: 'open' })
    }
    // Without a screen the person is told there is nothing to open, never sent to a refusal.
    expect(screens.length === 0).toBe(NO_SCREEN.has(group))
    if (screens.length === 0)
      expect(venueScreenAnswer('studio', viewer)).toEqual({ kind: 'nothing-to-open' })
  })
})
