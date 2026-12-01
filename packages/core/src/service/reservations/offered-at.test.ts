// `readReservationsOfferedAt` (#467): the admin frame asks once for every venue instead of once
// per venue, and its answer must be the one `readReservationAccess` gives venue by venue.
// Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import type { ServiceActor } from '../context'
import { readReservationAccess, readReservationsOfferedAt } from './read'

describe.skipIf(!hasDatabase)('which venues offer Reservations (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let withoutKeyId: string

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })

  beforeAll(async () => {
    world = await openServiceWorld('offered-at')
    ownerId = await world.addUser('owner')
    withoutKeyId = await world.addUser('member')
    await world.addStaff(['tables.open_close'], withoutKeyId)
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it('offers the venue to whoever works tonight’s reservations, as the single read does', async () => {
    const actor = user(ownerId)
    const single = await readReservationAccess(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })
    expect(single.ok).toBe(true)
    const offered = await readReservationsOfferedAt(world.app, {
      tenantId: world.tenantId,
      venueIds: [world.venueId],
      actor,
    })
    expect([...offered]).toEqual([world.venueId])
  })

  it('leaves out a venue where the person lacks the right, and one that is not the organisation’s', async () => {
    const actor = user(withoutKeyId)
    const single = await readReservationAccess(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })
    expect(single.ok).toBe(false)
    const offered = await readReservationsOfferedAt(world.app, {
      tenantId: world.tenantId,
      venueIds: [world.venueId, 'vn_ZYXWVUTSRQPONMLKJIHGFE'],
      actor,
    })
    expect(offered.size).toBe(0)
  })

  it('asks nothing for no venues', async () => {
    const offered = await readReservationsOfferedAt(world.app, {
      tenantId: world.tenantId,
      venueIds: [],
      actor: user(ownerId),
    })
    expect(offered.size).toBe(0)
  })
})
