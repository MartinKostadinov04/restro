// Says a role in the old ticks and speaks today's commands and checks with it, so a test written
// against the old list still asks the same of the product.
import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type ShippedRole,
  shippedRole,
  type Where,
} from '../../access'
import { newPermissionsOfRole } from '../../testing/old-permissions/convert'
import type { Permission } from '../../testing/old-permissions/list'
import { readStanding, type Standing } from '../access'
import type { ServiceActor } from '../context'

type Owner = {
  query: <R extends Record<string, unknown>>(
    sql: string,
    values: unknown[],
  ) => Promise<{ rows: R[] }>
}

/** The `role.save` that leaves a role, named by id or default kind, holding what `ticks` gave. */
export async function saveTicks(
  owner: Owner,
  tenantId: string,
  roleId: string,
  ticks?: readonly Permission[],
) {
  const { rows } = await owner.query<{ version: number; permissions: string[] }>(
    `select version, permissions from restro.roles
      where tenant_id = $1 and archived_at is null and (id = $2 or kind = $2)`,
    [tenantId, roleId],
  )
  const held =
    rows[0]?.permissions ?? (shippedRole(roleId as ShippedRole).permissions as readonly string[])
  const add = ticks === undefined ? [] : newPermissionsOfRole(ticks)
  return {
    type: 'role.save' as const,
    roleId: roleId as `rl_${string}`,
    version: rows[0]?.version ?? 1,
    add,
    remove:
      ticks === undefined
        ? []
        : held.filter((key): key is PermissionKey => !(add as readonly string[]).includes(key)),
    exactly: true as const,
  }
}

/** Every key the actor holds, each asked where it is held: at the venue, or for the organisation. */
export async function keysHeld(
  db: Parameters<typeof readStanding>[0],
  input: { tenantId: string; venueId: string; actor: ServiceActor },
): Promise<PermissionKey[]> {
  const { access }: Standing = await readStanding(db, {
    tenantId: input.tenantId,
    actor: input.actor,
    signedInAt: new Date(),
  })
  return PERMISSION_KEYS.filter((key) =>
    access.holds(key, {
      venueId: PERMISSION_LIST[key].place === 'org' ? null : input.venueId,
    } as Where<typeof key>),
  ).sort()
}
