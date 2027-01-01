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
} from '../../access'
import {
  DEFAULT_ROLE_PERMISSIONS,
  type DefaultRoleKind,
  isPermission,
  isSettingsPermission,
  PERMISSIONS,
  type Permission,
} from '../permissions'
import { newPermissionsOfRole } from './convert'

const entries = Object.entries(PERMISSION_LIST) as [PermissionKey, PermissionEntry][]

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
      // One permission follows from the kind of role, not from what it has ticked (`any_owner`).
      const listed = entries.filter(
        ([, { roles, today }]) => roles.includes(role) && today !== 'any_owner',
      )
      expect(listed.map(([key]) => key)).toEqual(
        newPermissionsOfRole(DEFAULT_ROLE_PERMISSIONS[kind]),
      )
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

  it('gives what follows from being an owner to the three owning roles and no other', () => {
    const byKind = entries.filter(([, { today }]) => today === 'any_owner')
    expect(byKind.map(([key]) => key)).toEqual(['payments.alerts'])
    for (const [key, { roles }] of byKind) {
      expect([...roles], key).toEqual(['owner', 'admin', 'venue_owner'])
      expect(newPermissionsOfRole(PERMISSIONS), key).not.toContain(key)
    }
  })

  it('gives a shared tablet with nobody named what it has today', () => {
    // `resolveGrants`: the shipped Staff role without its settings, whoever the tablet's account is.
    const device = DEFAULT_ROLE_PERMISSIONS.staff.filter((key) => !isSettingsPermission(key))
    const today = newPermissionsOfRole(device).filter(
      (key) => PERMISSION_LIST[key].signIn === 'tap',
    )
    // And what waits about money, which a tablet was shown although Staff are not (0104). The end
    // of the night and its payments it reads as Staff do, so those are among `today`.
    const tablet = [...TABLET_PERMISSIONS]
    expect(tablet).toContain('payments.todo_see')
    expect(today).toEqual(tablet.filter((key) => key !== 'payments.todo_see'))
  })
})
