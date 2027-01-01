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
import { defaultRoleOf, organizationRoleOf } from './shipped-roles'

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

  it('makes a venue’s Owner role once, named after it', async () => {
    const name = `  ${'Б'.repeat(130)}`
    const logged: LogEntryInput[] = []
    const make = () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        defaultRoleOf(
          { tx, tenantId: world.tenantId, provenance },
          'owner',
          { id: world.venueId, name },
          async (entry) => logged.push(entry),
        ),
      )
    const [one, two] = await Promise.all([make(), make()])
    expect(one).toBe(two)
    const ofVenue = await withTenantWrite(world.app, world.tenantId, (tx) =>
      tx
        .select({ id: roles.id, kind: roles.kind, name: roles.name })
        .from(roles)
        .where(eq(roles.venueId, world.venueId))
        .orderBy(asc(roles.kind)),
    )
    expect(ofVenue.filter(({ kind }) => kind === 'venue_owner')).toEqual([
      {
        id: one,
        kind: 'venue_owner',
        name: `${shippedRole('venue_owner').name} (${'Б'.repeat(100)})`,
      },
    ])
  })

  it('means the organisation’s Staff role, unless the venue kept one of its own', async () => {
    const staffHere = () =>
      withTenantWrite(world.app, world.tenantId, (tx) =>
        defaultRoleOf(
          { tx, tenantId: world.tenantId, provenance },
          'staff',
          { id: world.venueId, name: 'Club' },
          async () => undefined,
        ),
      )
    await world.owner.query(
      `update restro.roles set archived_at = now() where tenant_id = $1 and kind = 'staff'`,
      [world.tenantId],
    )
    const [one, two] = await Promise.all([staffHere(), staffHere()])
    expect(one).toBe(two)
    const { rows } = await world.owner.query(
      'select venue_id, name, permissions from restro.roles where id = $1',
      [one],
    )
    expect(rows).toEqual([
      { venue_id: null, name: 'Staff', permissions: [...shippedRole('staff').permissions] },
    ])

    await world.owner.query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ('rl_keptapart', $1, $2, 'Staff (Club)', '{}', 'staff', 1, 'restro', 'system', 'test')`,
      [world.tenantId, world.venueId],
    )
    expect(await staffHere()).toBe('rl_keptapart')
  })
})
