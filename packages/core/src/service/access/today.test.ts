// The new permission list (`core/src/access`) beside the permissions that decide today: `today` on
// each entry says who has it now, and the shipped roles and the shared tablet's list have to come
// out the same from both. It ends when nothing reads the old permissions any more.
import { describe, expect, it } from 'vitest'

import {
  type OldPermission,
  PERMISSION_LIST,
  type PermissionEntry,
  type PermissionKey,
  TABLET_PERMISSIONS,
  type TodayRule,
} from '../../access'
import {
  DEFAULT_ROLE_PERMISSIONS,
  type DefaultRoleKind,
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  isPermission,
  isSettingsPermission,
  PERMISSIONS,
  type Permission,
} from '../permissions'

const entries = Object.entries(PERMISSION_LIST) as [PermissionKey, PermissionEntry][]

/** Whether a venue role that holds `held` has it today. */
function venueRoleHas(rule: TodayRule, held: readonly Permission[]): boolean {
  const has = (key: OldPermission) => held.includes(key)
  if (typeof rule === 'object') {
    return 'anyOf' in rule ? rule.anyOf.some(has) : rule.allOf.every(has)
  }
  if (rule === 'beyond_staff') return held.length > 0 && !holdsStaffRightsOnly(held)
  if (rule === 'not_only_dj') return held.length > 0 && !holdsSongRightsOnly(held)
  return false
}

const SHIPPED = {
  owner: 'venue_owner',
  manager: 'manager',
  staff: 'staff',
} as const satisfies Record<DefaultRoleKind, string>

describe('the permission list and today', () => {
  it('spells the old permissions as the service side does', () => {
    const same: [OldPermission, Permission] extends [Permission, OldPermission] ? true : false =
      true
    expect(same).toBe(true)
    const named = entries.flatMap(([, { today }]) =>
      typeof today !== 'object' ? [] : 'anyOf' in today ? today.anyOf : today.allOf,
    )
    expect(named.every(isPermission)).toBe(true)
    // `settings.codes` decides nothing on its own: codes are the owner's and admin's.
    expect(PERMISSIONS.filter((key) => !named.includes(key))).toEqual(['settings.codes'])
  })

  it.each(Object.entries(SHIPPED) as [DefaultRoleKind, (typeof SHIPPED)[DefaultRoleKind]][])(
    'gives the shipped %s role at a venue what it has today',
    (kind, role) => {
      const listed = entries.filter(([, { roles }]) => roles.includes(role))
      const today = entries.filter(([, entry]) =>
        venueRoleHas(entry.today, DEFAULT_ROLE_PERMISSIONS[kind]),
      )
      expect(listed.map(([key]) => key)).toEqual(today.map(([key]) => key))
    },
  )

  it('gives an owner everything a club can hold, and an admin all but the owner’s own', () => {
    for (const [key, { place, roles, today }] of entries) {
      expect(roles.includes('owner'), key).toBe(place !== 'restro')
      expect(today === 'restro', key).toBe(place === 'restro')
      const ownersAlone = today === 'owner_only' || today === 'nobody' || today === 'restro'
      expect(roles.includes('admin'), key).toBe(!ownersAlone)
    }
  })

  it('gives a shared tablet with nobody named what it has today', () => {
    // `resolveGrants`: the shipped Staff role without its settings, whoever the tablet's account is.
    const device = DEFAULT_ROLE_PERMISSIONS.staff.filter((key) => !isSettingsPermission(key))
    const today = entries.filter(
      ([, entry]) => entry.signIn === 'tap' && venueRoleHas(entry.today, device),
    )
    expect(today.map(([key]) => key)).toEqual([...TABLET_PERMISSIONS])
  })
})
