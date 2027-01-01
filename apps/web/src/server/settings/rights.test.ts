// Which controls a settings screen draws (D212): one for each key the person holds, and none for a
// key they do not. A sign-in that is only too old keeps the control; a shared tablet draws none.
import type { PermissionKey } from '@restro/core'
import type { Standing } from '@restro/core/service'
import { standingOfPerson } from '@restro/core/service/access-testing'
import { describe, expect, it, vi } from 'vitest'

const TENANT = 'tn_0123456789ABCDEFGHIJKL'
const VENUE = 'vn_0123456789ABCDEFGHIJKL'

const chosen = vi.hoisted(() => ({ standing: null as Standing | null }))
vi.mock('@restro/core/service', () => ({ readStanding: async () => chosen.standing }))
vi.mock('../db', () => ({ getPool: () => ({}) }))
vi.mock('../session', () => ({
  requireTenant: async () => ({
    organization: { id: TENANT },
    user: { id: 'u1' },
    sessionId: 's1',
    facts: {},
  }),
}))
vi.mock('../staff/facts', () => ({ factsOfSignIn: async () => ({}) }))
vi.mock('../staff/acting', () => ({
  signedInActor: async () => ({ kind: 'user', userId: 'u1', sessionId: 's1' }),
}))

const { organizationKeysShown, venueKeysShown } = await import('./rights')

type Keys = readonly PermissionKey[]
type WayIn = { way: 'session'; fresh: boolean } | { way: 'tablet_pin'; venueId: string; keys: Keys }
type Input = Parameters<typeof standingOfPerson>[0]

function holding(keys: Keys, wayIn: WayIn, at: string | null) {
  chosen.standing = standingOfPerson(
    {
      tenantId: TENANT,
      venues: [
        { venueId: VENUE, modules: { ordering: true, reservations: true, song_requests: true } },
      ],
      roles: [{ kind: null, venueId: at, keys }] as unknown as Input['roles'],
      wayIn: wayIn as unknown as Input['wayIn'],
      who: { kind: 'person', staffMemberId: null, userId: 'u1' },
    },
    wayIn.way !== 'session' || wayIn.fresh,
  )
}

const VENUE_KEYS = ['venue.order_rules', 'venue.hours', 'account.minimum'] as const
const ORG_KEYS = ['pos.edit', 'venues.create', 'owner.venue_delete'] as const

describe('the controls a settings screen draws', () => {
  it('are those of the keys held, and no other', async () => {
    holding(['venue.see', 'venue.hours'], { way: 'session', fresh: true }, VENUE)
    expect(await venueKeysShown(VENUE, VENUE_KEYS)).toEqual(['venue.hours'])
  })

  it('stay when the sign-in is only too old', async () => {
    holding(['venue.see', 'venue.hours'], { way: 'session', fresh: false }, VENUE)
    expect(await venueKeysShown(VENUE, VENUE_KEYS)).toEqual(['venue.hours'])
  })

  it('are none on a shared tablet', async () => {
    holding(
      ['venue.see', 'venue.hours'],
      { way: 'tablet_pin', venueId: VENUE, keys: ['venue.see', 'venue.hours'] },
      VENUE,
    )
    expect(await venueKeysShown(VENUE, VENUE_KEYS)).toEqual([])
  })

  it('draw nothing of the organisation from a role held at one venue', async () => {
    holding(['pos.edit', 'venues.create'], { way: 'session', fresh: true }, VENUE)
    expect(await organizationKeysShown(ORG_KEYS)).toEqual([])
  })

  it('draw the organisation keys held everywhere', async () => {
    holding(['pos.edit'], { way: 'session', fresh: true }, null)
    expect(await organizationKeysShown(ORG_KEYS)).toEqual(['pos.edit'])
  })
})
