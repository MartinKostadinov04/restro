// A role made on the roles page may hold any one group of permissions and nothing else (D212). Each
// group alone opens the screen it is for.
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
  TONIGHT_SEES,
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
    tonight: TONIGHT_SEES.some(has),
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
  'records.night': 'tonight',
  'records.log': 'tonight',
  'bookings.see': 'reservations',
  'guests.see': 'reservations',
  'songs.see': 'songs',
}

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
    // Every group has a screen of its own.
    expect(screens).not.toEqual([])
  })
})
