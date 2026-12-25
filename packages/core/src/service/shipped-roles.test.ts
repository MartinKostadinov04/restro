// The roles Restro ships are made the first time something needs them (D212), so two writers can
// need the same one at once. These hold that each place ends up with one of each, holding what the
// permission list ships, in a real Postgres.
import { roles } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PERMISSION_LIST_VERSION, shippedRole } from '../access'
import { hasDatabase } from '../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { LogEntryInput } from './log'
import { makeVenueRoles, organizationRoleOf } from './shipped-roles'

const provenance = { source: 'restro', actor: 'system', jobId: 'test' } as const

describe.skipIf(!hasDatabase)('the roles Restro ships, made when needed', () => {
  let world: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('shipped-roles')
  })
  afterAll(async () => {
    await world.close()
  })

  const live = (kind: 'owner' | 'admin' | 'shared_tablet') =>
    withTenantWrite(world.app, world.tenantId, (tx) =>
      tx
        .select()
        .from(roles)
        .where(and(eq(roles.kind, kind), isNull(roles.archivedAt))),
    )

  it('makes one organisation role when two writers need it at once, and says so once', async () => {
    const logged: LogEntryInput[] = []
    const make = () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        organizationRoleOf({ tx, tenantId: world.tenantId, provenance }, 'admin', async (entry) => {
          logged.push(entry)
        }),
      )
    const [first, second] = await Promise.all([make(), make()])
    expect(second).toBe(first)
    expect(await make()).toBe(first)
    expect(await live('admin')).toMatchObject([
      {
        id: first,
        name: shippedRole('admin').name,
        permissions: [...shippedRole('admin').permissions],
        venueId: null,
        catalogueSeen: PERMISSION_LIST_VERSION,
      },
    ])
    expect(logged).toEqual([
      { kind: 'role.changed', toState: 'created', details: { roleId: first } },
    ])
  })

  it('makes a venue’s three roles once, names its Owner after it and keeps an edited one', async () => {
    const name = `  ${'Б'.repeat(130)}`
    const make = () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        makeVenueRoles({ tx, tenantId: world.tenantId, provenance }, { id: world.venueId, name }),
      )
    const ofVenue = () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        tx
          .select({ kind: roles.kind, name: roles.name, permissions: roles.permissions })
          .from(roles)
          .where(eq(roles.venueId, world.venueId))
          .orderBy(asc(roles.kind)),
      )
    await Promise.all([make(), make()])
    const made = await ofVenue()
    expect(made.map((role) => role.kind)).toEqual(['manager', 'staff', 'venue_owner'])
    expect(made[2]?.name).toBe(`${shippedRole('venue_owner').name} (${'Б'.repeat(100)})`)
    expect(made[1]?.permissions).toEqual([...shippedRole('staff').permissions])

    await world.owner.query(
      `update restro.roles set permissions = '{}', edited_at = now() where venue_id = $1 and kind = 'staff'`,
      [world.venueId],
    )
    await make()
    const after = await ofVenue()
    expect(after).toHaveLength(3)
    expect(after[1]?.permissions).toEqual([])
  })
})
