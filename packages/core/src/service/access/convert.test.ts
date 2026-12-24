// The way from today's permissions to the new list and back (the permissions plan, §7): what a role
// holds today turns into fine permissions, and a check that has not moved yet asks its old question
// of them. Neither direction may give anybody something they didn't have.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { PERMISSION_LIST, shippedRole, TABLET_PERMISSIONS } from '../../access'
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, type Permission } from '../permissions'
import { newPermissionsOfRole, oldPermissionsOfRole, oldPermissionsOfTablet } from './convert'

/** The two that do not come back as they went (plan §7), and what they come back as. */
const NOT_THE_SAME: Partial<Record<Permission, readonly Permission[]>> = {
  // Decides nothing without being owner or admin, so nothing carries it.
  'settings.codes': [],
  // The whole night contains the night.
  'night.view_full': ['night.view', 'night.view_full'],
}

const thereAndBack = (held: readonly Permission[]) =>
  oldPermissionsOfRole(newPermissionsOfRole(held))

describe('today’s permissions as the new list, and back', () => {
  it.each(PERMISSIONS)('brings %s back on its own', (key) => {
    expect(thereAndBack([key])).toEqual(NOT_THE_SAME[key] ?? [key])
  })

  it('brings any set of them back', () => {
    fc.assert(
      fc.property(fc.subarray([...PERMISSIONS]), (held) => {
        const back = new Set(held.flatMap((key) => NOT_THE_SAME[key] ?? [key]))
        expect(thereAndBack(held)).toEqual(PERMISSIONS.filter((key) => back.has(key)))
      }),
      { numRuns: 2000 },
    )
  })

  it('needs both halves of a permission that comes from two of today’s', () => {
    for (const key of ['bookings.delete_any', 'bookings.put_back'] as const) {
      expect(newPermissionsOfRole(['reservations.manage'])).not.toContain(key)
      expect(newPermissionsOfRole(['reservations.tonight'])).not.toContain(key)
      expect(newPermissionsOfRole(['reservations.tonight', 'reservations.manage'])).toContain(key)
    }
    expect(newPermissionsOfRole(['reservations.manage'])).toContain('booking_money.cash')
  })

  it('does not open the Studio and the settings for Staff with the DJ’s queue', () => {
    const staff = DEFAULT_ROLE_PERMISSIONS.staff
    const opens = (held: readonly Permission[]) => newPermissionsOfRole(held).includes('menu.see')
    expect(opens([...staff, 'songs.queue'])).toBe(false)
    expect(opens(['songs.queue', 'ordering.pause'])).toBe(false)
    expect(opens(['songs.queue'])).toBe(false)
    // Anything else beyond Staff still opens them, the song settings included.
    expect(opens([...staff, 'settings.songs'])).toBe(true)
    expect(opens([...staff, 'songs.queue', 'log.view'])).toBe(true)
    expect(newPermissionsOfRole([...staff, 'songs.queue'])).toContain('songs.see')
  })

  it('gives nothing for nothing, and never the owner’s or Restro’s own', () => {
    expect(newPermissionsOfRole([])).toEqual([])
    for (const key of newPermissionsOfRole(PERMISSIONS)) {
      expect(['owner_or_admin', 'owner_only', 'nobody', 'restro']).not.toContain(
        PERMISSION_LIST[key].today,
      )
    }
  })

  it('answers for a tablet with nobody named as today: Staff’s rights, and never more', () => {
    expect(oldPermissionsOfTablet(TABLET_PERMISSIONS)).toEqual([...DEFAULT_ROLE_PERMISSIONS.staff])
    expect(oldPermissionsOfTablet(shippedRole('manager').permissions)).toEqual([
      ...DEFAULT_ROLE_PERMISSIONS.staff,
    ])
    expect(oldPermissionsOfTablet([])).toEqual([])
    // The screens of the night are the least it needs for any of them.
    const blind = TABLET_PERMISSIONS.filter((key) => key !== 'tonight.see')
    expect(oldPermissionsOfTablet(blind)).toEqual([])
  })

  it('does not take a part of an old permission for the whole of it', () => {
    // One of the four that `tables.open_close` turns into: an old check would open the other three.
    expect(oldPermissionsOfRole(['tonight.table_open'])).toEqual([])
    expect(oldPermissionsOfRole(['no.such_key', 'songs.see'])).toEqual([])
  })
})
