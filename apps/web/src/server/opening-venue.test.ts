import { newId } from '@restro/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const world = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  shared: false,
  staff: null as { venueId: string; tab: null } | null,
  cards: [] as { id: string }[],
}))

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'restro_last_venue' && world.cookie !== undefined
        ? { name, value: world.cookie }
        : undefined,
  }),
}))
vi.mock('./db', () => ({ getPool: () => ({}) }))
vi.mock('./staff/facts', () => ({
  tabletOfSignIn: async () => (world.shared ? { venueId: 'vn_1', name: 'Bar' } : null),
}))
vi.mock('./tonight/landing', () => ({ staffLanding: async () => world.staff }))
vi.mock('./venues', () => ({ listVenueCards: async () => world.cards, getVenue: async () => null }))
vi.mock('./venue-viewer', () => ({ reachesEveryVenue: async () => true, venueViewerOf: vi.fn() }))

import { openingVenueFor } from './opening-venue'

const person = { tenantId: 'org', userId: 'u', sessionId: 's', role: 'owner' }
const A = newId('vn')
const B = newId('vn')

describe('openingVenueFor (D158)', () => {
  beforeEach(() => {
    world.cookie = undefined
    world.shared = false
    world.staff = null
    world.cards = [{ id: A }, { id: B }]
  })

  it('opens the remembered venue of several', async () => {
    world.cookie = B
    expect(await openingVenueFor(person)).toBe(B)
  })

  it('opens the only venue', async () => {
    world.cards = [{ id: A }]
    expect(await openingVenueFor(person)).toBe(A)
  })

  it('falls back to the list for a cookie of a venue the person cannot open', async () => {
    world.cookie = newId('vn')
    expect(await openingVenueFor(person)).toBeNull()
  })

  it('leaves a shared device to its own landing', async () => {
    world.shared = true
    world.cards = [{ id: A }]
    expect(await openingVenueFor(person)).toBeNull()
  })

  it("leaves a staff-only sign-in to D141's landing", async () => {
    world.staff = { venueId: A, tab: null }
    world.cards = [{ id: A }]
    expect(await openingVenueFor(person)).toBeNull()
  })
})
