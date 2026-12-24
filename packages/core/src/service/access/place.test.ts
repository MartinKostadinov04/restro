import { describe, expect, it } from 'vitest'

import type { HeldRole } from '../../access/closed'
import {
  DEFAULT_ROLE_PERMISSIONS,
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  PERMISSIONS,
  type Permission,
} from '../permissions'
import { newPermissionsOfRole } from './convert'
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
    expect(organizationRoleIn(factsOf([{ kind: 'admin', venueId: null, keys: [] }]))).toBe('admin')
    expect(organizationRoleIn(factsOf([]))).toBe('member')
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
        staffOnly: holdsStaffRightsOnly([old]) || old === 'songs.queue',
        songsOnly: holdsSongRightsOnly([old]),
      })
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
