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
import { venueRoleIn } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import { type VenueViewer, venueScreenAnswer, venueScreensOf } from './venue-screen-rules'

/** As `venueViewerOf` reads it, every module on. */
function viewerWith(keys: readonly PermissionKey[]): VenueViewer {
  const has = (key: PermissionKey) => keys.includes(key)
  const role = { kind: null, venueId: 'vn_1', keys }
  return {
    sharedDevice: false,
    ...venueRoleIn(
      {
        tenantId: 'tn_1',
        who: { userId: 'us_1', sessionId: 'se_1' },
        team: false,
        member: true,
        ended: false,
        tablet: null,
        tabletStopped: false,
        person: { id: 'sm_1', userId: 'us_1', name: 'Ani' },
        roles: [role],
      },
      'vn_1',
    ),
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

describe('a role that holds one group of permissions alone', () => {
  it.each([...groups])('%s opens the screens it is for', (_group, own) => {
    const keys = withNeeds(own)
    const viewer = viewerWith(keys)
    const screens = venueScreensOf(viewer)
    for (const [key, screen] of Object.entries(OPENS)) {
      if (!keys.some((held) => held === key) || screen === undefined) continue
      expect(screens).toContain(screen)
      expect(venueScreenAnswer(screen, viewer)).toEqual({ kind: 'open' })
    }
    expect(screens.length).toBeGreaterThan(0)
  })
})
