import { describe, expect, it } from 'vitest'
import { shippedRole } from '../../access'
import type { HeldRole } from '../../access/closed'
import { newPermissionsOfRole } from '../../testing/old-permissions/convert'
import { DEFAULT_ROLE_PERMISSIONS, type Permission } from '../../testing/old-permissions/list'
import type { ActorFacts } from './facts'
import { holdsAtVenue, holdsOfOrganization, holdsRoleIn } from './place'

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

describe('a permission of the organisation', () => {
  it('is held by the Owner role, or any role for the whole organisation holding one', () => {
    expect(holdsOfOrganization(factsOf([{ kind: 'owner', venueId: null }]))).toBe(true)
    const keys = shippedRole('admin').permissions
    expect(holdsOfOrganization(factsOf([{ kind: 'admin', venueId: null, keys }]))).toBe(true)
    expect(holdsOfOrganization(factsOf([{ kind: null, venueId: null, keys: ['menu.see'] }]))).toBe(
      false,
    )
    expect(holdsOfOrganization(factsOf([]))).toBe(false)
  })

  it('is not held through a role at one venue', () => {
    const owner = factsOf([{ kind: 'venue_owner', venueId: 'vn_1', keys: ['menu.see'] }])
    expect(holdsOfOrganization(owner)).toBe(false)
  })

  it('is nothing for somebody who has left', () => {
    const left = factsOf([{ kind: 'owner', venueId: null }], { ended: true })
    expect(holdsOfOrganization(left)).toBe(false)
  })
})

describe('a role at a venue', () => {
  it('counts only at its own venue', () => {
    const facts = factsOf([roleAt('vn_1', DEFAULT_ROLE_PERMISSIONS.manager)])
    expect(holdsRoleIn(facts, 'vn_1')).toBe(true)
    expect(holdsRoleIn(facts, 'vn_2')).toBe(false)
  })

  it('is no role for one that holds nothing, somebody who left, or a shared tablet', () => {
    const manager = [roleAt('vn_1', DEFAULT_ROLE_PERMISSIONS.manager)]
    const tablet = { id: 'sd_1', venueId: 'vn_1', name: 'Bar', keys: [], person: null }
    expect(holdsRoleIn(factsOf([roleAt('vn_1', [])]), 'vn_1')).toBe(false)
    expect(holdsRoleIn(factsOf(manager, { ended: true }), 'vn_1')).toBe(false)
    expect(holdsRoleIn(factsOf(manager, { member: false }), 'vn_1')).toBe(false)
    expect(holdsRoleIn(factsOf(manager, { tablet }), 'vn_1')).toBe(false)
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
