import { describe, expect, it } from 'vitest'

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  SHIPPED_ROLES,
  shippedRole,
  TABLET_PERMISSIONS,
} from './index'

const placeOf = (key: (typeof PERMISSION_KEYS)[number]) => PERMISSION_LIST[key].place

describe('the roles as Restro ships them', () => {
  it('gives the shared tablet exactly what a tablet has today with nobody named', () => {
    expect([...shippedRole('shared_tablet').permissions].sort()).toEqual(
      [...TABLET_PERMISSIONS].sort(),
    )
  })

  it('gives the tablet only what works at a tap', () => {
    for (const key of shippedRole('shared_tablet').permissions) {
      expect(PERMISSION_LIST[key].signIn, key).toBe('tap')
    }
  })

  it('gives the owner everything a club can hold', () => {
    expect(shippedRole('owner').permissions).toEqual(
      PERMISSION_KEYS.filter((key) => placeOf(key) !== 'restro'),
    )
  })

  it('gives no role anything of Restro’s, and a venue’s role nothing of the organisation', () => {
    for (const kind of SHIPPED_ROLES) {
      const places = shippedRole(kind).permissions.map(placeOf)
      expect(places, kind).not.toContain('restro')
      if (kind !== 'owner' && kind !== 'admin') expect(places, kind).not.toContain('org')
    }
  })

  // The table refuses a key by this beginning (`roles_permissions`), because it has no list.
  it('begins Restro’s own keys with "restro.", and no other', () => {
    for (const key of PERMISSION_KEYS) {
      expect(key.startsWith('restro.'), key).toBe(placeOf(key) === 'restro')
      expect(key).toMatch(/^[a-z_]+[.][a-z_]+$/)
    }
  })
})
