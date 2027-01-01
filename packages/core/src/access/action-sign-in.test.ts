import { describe, expect, it } from 'vitest'

import { ACTION_SIGN_IN, type ActionName } from './action-sign-in'
import { type HeldRole, makeAccess } from './closed'
import { PERMISSION_LIST, type PermissionKey, type PersonWayIn } from './index'

const A = 'venue-a'
const OFF = { ordering: false, reservations: false, song_requests: false }
const access = (
  keys: readonly PermissionKey[],
  wayIn: PersonWayIn,
  venueId: string | null = null,
) =>
  makeAccess({
    tenantId: 'org-1',
    venues: [{ venueId: A, modules: OFF }],
    roles: [{ kind: null, venueId, keys } satisfies HeldRole],
    wayIn,
    who: { kind: 'person', staffMemberId: 'staff-1', userId: 'user-1' },
  })
const OLD: PersonWayIn = { way: 'session', fresh: false }
const FRESH: PersonWayIn = { way: 'session', fresh: true }

describe('an action with a sign-in level of its own', () => {
  // Each one is somebody let in on less than the permission's own level. A new line is a decision
  // about what a person may do, so it is written here too, by hand.
  it('is one of these', () => {
    expect(
      Object.entries(ACTION_SIGN_IN).map(([name, { key, signIn }]) => [name, key, signIn]),
    ).toEqual([
      ['venue.restore', 'owner.venue_delete', 'own'],
      ['account.return', 'account.connect', 'own'],
    ])
  })

  it('differs from its permission, and says why', () => {
    for (const { key, signIn, why } of Object.values(ACTION_SIGN_IN)) {
      expect(signIn).not.toBe(PERMISSION_LIST[key].signIn)
      expect(why.length).toBeGreaterThan(20)
    }
  })

  it('passes an old sign-in, and opens nothing else of the permission', () => {
    const owner = access(['owner.venue_delete'], OLD)
    expect(owner.mayDo('venue.restore', { venueId: null })).toBe(true)
    expect(owner.holds('owner.venue_delete', { venueId: null })).toBe(false)
    expect(owner.check('owner.venue_delete', { venueId: null })).toBeNull()
  })

  it('still asks the permission, held for the whole organisation', () => {
    const where = { venueId: null }
    expect(access(['owner.rename'], FRESH).mayDo('venue.restore', where)).toBe(false)
    expect(access(['owner.venue_delete'], FRESH, A).mayDo('venue.restore', where)).toBe(false)
    expect(access(['owner.venue_delete'], { way: 'telegram' }).mayDo('venue.restore', where)).toBe(
      false,
    )
  })

  it('refuses a name that is not one of them', () => {
    const owner = access(['owner.venue_delete'], FRESH)
    for (const name of ['venue.delete', 'toString', '__proto__']) {
      expect(owner.mayDo(name as ActionName, { venueId: null })).toBe(false)
    }
  })
})
