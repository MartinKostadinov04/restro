import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  shippedRole,
  withNeeds,
} from '../../access'
import type { HeldRole } from '../../access/closed'
import { newPermissionsOfRole } from '../../testing/old-permissions/convert'
import {
  DEFAULT_ROLE_PERMISSIONS,
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  PERMISSIONS,
  type Permission,
} from '../permissions'
import type { ActorFacts } from './facts'
import { holdsAtVenue, organizationRoleIn, venueRoleIn } from './place'

const factsOf = (roles: readonly HeldRole[], over: Partial<ActorFacts> = {}): ActorFacts => ({
  tenantId: 'tn_1',
  who: { userId: 'us_1', sessionId: 'se_1' },
  team: false,
  member: true,
  ended: false,
  tablet: null,
  tabletStopped: false,
  person: { id: 'sf_1', userId: 'us_1', name: 'Ani' },
  roles,
  ...over,
})
const roleAt = (venueId: string, held: readonly Permission[]): HeldRole => ({
  kind: null,
  venueId,
  keys: newPermissionsOfRole(held),
})

describe('the role in the organisation', () => {
  it('is the kind of the role held for the whole organisation', () => {
    expect(organizationRoleIn(factsOf([{ kind: 'owner', venueId: null }]))).toBe('owner')
    const keys = shippedRole('admin').permissions
    expect(organizationRoleIn(factsOf([{ kind: 'admin', venueId: null, keys }]))).toBe('admin')
    expect(organizationRoleIn(factsOf([]))).toBe('member')
  })

  it('is an admin while the Admin role holds all that the old question stands for', () => {
    const admin = (keys: readonly PermissionKey[]) =>
      organizationRoleIn(factsOf([{ kind: 'admin', venueId: null, keys }]))
    const shipped = shippedRole('admin').permissions
    expect(admin(shipped.filter((key) => key !== 'menu.item_price'))).toBe('member')
    expect(admin(shipped.filter((key) => key !== 'calls.answer'))).toBe('admin')
    expect(admin([])).toBe('member')
  })

  it('is no owner by the Owner role of one venue', () => {
    const owner = factsOf([{ kind: 'venue_owner', venueId: 'vn_1', keys: ['menu.see'] }])
    expect(organizationRoleIn(owner)).toBe('member')
  })

  it('is nothing for somebody who has left', () => {
    const left = factsOf([{ kind: 'owner', venueId: null }], { ended: true })
    expect(organizationRoleIn(left)).toBe('member')
  })
})

describe('what a role opens at a venue', () => {
  it('counts only at its own venue', () => {
    const facts = factsOf([roleAt('vn_1', DEFAULT_ROLE_PERMISSIONS.manager)])
    expect(venueRoleIn(facts, 'vn_1')).toEqual({
      venueRole: true,
      staffOnly: false,
      songsOnly: false,
    })
    expect(venueRoleIn(facts, 'vn_2').venueRole).toBe(false)
  })

  it('says for every single permission what the old tick said', () => {
    for (const old of PERMISSIONS) {
      const opened = venueRoleIn(factsOf([roleAt('vn_1', [old])]), 'vn_1')
      expect(opened, old).toEqual({
        venueRole: true,
        // The DJ's queue alone was never Staff's; it opens the booth and nothing else either way.
        staffOnly: holdsStaffRightsOnly([old]),
        songsOnly: holdsSongRightsOnly([old]),
      })
    }
  })

  it('says for any ticks what the old rule said: nothing beyond Staff, or the DJ’s alone', () => {
    fc.assert(
      fc.property(fc.subarray([...PERMISSIONS], { minLength: 1 }), (held) => {
        const songsOnly = holdsSongRightsOnly(held)
        expect(venueRoleIn(factsOf([roleAt('vn_1', held)]), 'vn_1')).toEqual({
          venueRole: true,
          staffOnly:
            !songsOnly && held.every((old) => old === 'songs.queue' || holdsStaffRightsOnly([old])),
          songsOnly,
        })
      }),
    )
  })

  it('takes no role for a DJ’s or Staff’s by what it lacks', () => {
    for (const key of PERMISSION_KEYS) {
      if (PERMISSION_LIST[key].place !== 'venue') continue
      const keys = withNeeds([key])
      const { songsOnly, staffOnly } = venueRoleIn(
        factsOf([{ kind: null, venueId: 'vn_1', keys }]),
        'vn_1',
      )
      if (songsOnly) expect(PERMISSION_LIST[key].area, key).toBe('songs')
      if (staffOnly)
        expect(shippedRole('staff').permissions, key).toEqual(expect.arrayContaining(keys))
    }
  })

  it('keeps Staff who also work the queue out of the Studio and the settings', () => {
    const held = [...DEFAULT_ROLE_PERMISSIONS.staff, 'songs.queue'] as const
    expect(venueRoleIn(factsOf([roleAt('vn_1', held)]), 'vn_1')).toEqual({
      venueRole: true,
      staffOnly: true,
      songsOnly: false,
    })
  })

  it('is no role for one that holds nothing, somebody who left, or a shared tablet', () => {
    const manager = [roleAt('vn_1', DEFAULT_ROLE_PERMISSIONS.manager)]
    const tablet = { id: 'sd_1', venueId: 'vn_1', name: 'Bar', keys: [], person: null }
    expect(venueRoleIn(factsOf([roleAt('vn_1', [])]), 'vn_1').venueRole).toBe(false)
    expect(venueRoleIn(factsOf(manager, { ended: true }), 'vn_1').venueRole).toBe(false)
    expect(venueRoleIn(factsOf(manager, { member: false }), 'vn_1').venueRole).toBe(false)
    expect(venueRoleIn(factsOf(manager, { tablet }), 'vn_1').venueRole).toBe(false)
  })
})

describe('one permission at a venue', () => {
  const marks = [roleAt('vn_1', ['sold_out'])]

  it('is held through a role at that venue, or one for every venue', () => {
    expect(holdsAtVenue(factsOf(marks), 'vn_1', 'menu.item_sold_out')).toBe(true)
    expect(holdsAtVenue(factsOf(marks), 'vn_2', 'menu.item_sold_out')).toBe(false)
    const owner = factsOf([{ kind: 'owner', venueId: null }])
    expect(holdsAtVenue(owner, 'vn_2', 'menu.item_sold_out')).toBe(true)
    expect(
      holdsAtVenue(factsOf([roleAt('vn_1', ['night.view'])]), 'vn_1', 'menu.item_sold_out'),
    ).toBe(false)
  })

  it('is nobody’s who has left, nor a shared tablet’s', () => {
    expect(holdsAtVenue(factsOf(marks, { ended: true }), 'vn_1', 'menu.item_sold_out')).toBe(false)
    const tablet = { id: 'sd_1', venueId: 'vn_1', name: 'Bar', keys: [], person: null }
    expect(holdsAtVenue(factsOf(marks, { tablet }), 'vn_1', 'menu.item_sold_out')).toBe(false)
  })
})
