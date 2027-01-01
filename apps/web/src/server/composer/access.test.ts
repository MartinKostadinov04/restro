// Settings › Integrations opens for whoever holds a POS permission, however old the sign-in: the
// page only looks, and each action asks for the fresh sign-in itself (D122 §7).
import type { PermissionKey } from '@restro/core'
import { standingOfPerson } from '@restro/core/service/access-testing'
import { describe, expect, it, vi } from 'vitest'

const TENANT = 'tn_0123456789ABCDEFGHIJKL'
const chosen = vi.hoisted(() => ({ keys: [] as readonly string[] }))

vi.mock('@restro/core/service', () => ({
  // A sign-in time that is handed in counts as it would; none at all is never fresh.
  readStanding: async (_pool: unknown, input: { signedInAt?: Date }) => {
    type Input = Parameters<typeof standingOfPerson>[0]
    const fresh = input.signedInAt !== undefined
    return standingOfPerson(
      {
        tenantId: TENANT,
        venues: [],
        roles: [{ kind: null, venueId: null, keys: chosen.keys }] as unknown as Input['roles'],
        wayIn: { way: 'session', fresh } as Input['wayIn'],
        who: { kind: 'person', staffMemberId: null, userId: 'u1' },
      },
      fresh,
    )
  },
}))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found')
  },
}))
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
vi.mock('../venues', () => ({ listVenues: async () => [] }))

const { connectionsToShow } = await import('./access')

const holding = (...keys: PermissionKey[]) => {
  chosen.keys = keys
}

describe('who Settings › Integrations opens for', () => {
  it.each(['pos.connect', 'pos.edit', 'pos.remove', 'pos.sync_all'] as const)(
    'opens for somebody who holds only %s',
    async (key) => {
      holding(key)
      expect(await connectionsToShow()).toMatchObject({ tenantId: TENANT, venueId: null })
    },
  )

  it('is not there for somebody who holds no POS permission', async () => {
    holding('venues.create')
    await expect(connectionsToShow()).rejects.toThrow('not found')
  })
})
