// The rows of who may do what (D212), written straight into the database: for test worlds, for the
// seeds of the end-to-end tests and for the demo venues. The app itself writes them only through
// `applyService` and `applyOrganization`; dependency-cruiser keeps this out of it
// (`role-rows-only-from-tests-and-seeds`). A venue role is given as today's permissions, the way
// the settings page edits one, and stored as what the conversion makes of them.

import { PERMISSION_LIST_VERSION, type ShippedRole, shippedRole } from '../access'
import { newId } from '../ids'
import { newPermissionsOfRole } from './old-permissions/convert'
import type { Permission } from './old-permissions/list'

export { newPermissionsOfRole } from './old-permissions/convert'
export { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, type Permission } from './old-permissions/list'

/** The database owner's connection: these rows are written past row-level security. */
export interface OwnerConnection {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export type EverywhereRole = 'owner' | 'admin'

export type VenueRoleRow = {
  readonly venueId: string
  readonly name: string
  readonly id?: string
} & (
  | {
      /** Today's permissions, as the settings page names them. */
      readonly permissions: readonly string[]
      readonly kind?: VenueRoleKind
    }
  /** A default role nobody has edited: what Restro ships it with. */
  | { readonly permissions?: undefined; readonly kind: VenueRoleKind }
)

type VenueRoleKind = Extract<ShippedRole, 'venue_owner' | 'manager' | 'staff'>

export function roleRows(owner: OwnerConnection, tenantId: string, job = 'test-seed') {
  const seed = ['restro', 'system', job]
  const heldBy = (permissions: readonly string[]) =>
    newPermissionsOfRole(permissions as readonly Permission[])

  /** The account's person in the organisation, made if it has none; without an account, a new one. */
  async function personOf(userId: string | null, name = 'Test person'): Promise<string> {
    if (userId !== null) {
      const { rows } = await owner.query(
        `select id from restro.staff_members
          where tenant_id = $1 and user_id = $2 and archived_at is null`,
        [tenantId, userId],
      )
      if (rows[0] !== undefined) return String(rows[0].id)
    }
    const id = newId('sm')
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, tenantId, name, userId, ...seed],
    )
    return id
  }

  /** The organisation's own Owner, Admin or Shared tablet role, made if it has none. */
  async function organizationRole(kind: EverywhereRole | 'shared_tablet'): Promise<string> {
    const { name, permissions } = shippedRole(kind)
    await owner.query(
      `insert into restro.roles
         (id, tenant_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`,
      [newId('rl'), tenantId, name, [...permissions], kind, PERMISSION_LIST_VERSION, ...seed],
    )
    const { rows } = await owner.query(
      'select id from restro.roles where tenant_id = $1 and kind = $2 and archived_at is null',
      [tenantId, kind],
    )
    return String(rows[0]?.id)
  }

  /** The account holds nothing for the whole organisation from now on. */
  async function leaveEverywhere(userId: string): Promise<void> {
    await owner.query(
      `update restro.role_assignments a set ended_at = now()
         from restro.staff_members sm
        where a.tenant_id = $1 and a.venue_id is null and a.ended_at is null
          and sm.tenant_id = a.tenant_id and sm.id = a.staff_member_id and sm.user_id = $2`,
      [tenantId, userId],
    )
  }

  /** Makes the account an owner or an admin, whichever it was; answers with its person. */
  async function holdEverywhere(
    userId: string,
    role: EverywhereRole,
    name?: string,
  ): Promise<string> {
    const staffMemberId = await personOf(userId, name)
    await leaveEverywhere(userId)
    await owner.query(
      `insert into restro.role_assignments
         (id, tenant_id, staff_member_id, role_id, role_holder, source, actor, job_id)
       select $1, r.tenant_id, $2, r.id, r.holder, $4, $5, $6 from restro.roles r where r.id = $3`,
      [newId('ra'), staffMemberId, await organizationRole(role), ...seed],
    )
    return staffMemberId
  }

  async function venueRole(role: VenueRoleRow): Promise<string> {
    const id = role.id ?? newId('rl')
    await owner.query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        tenantId,
        role.venueId,
        role.name,
        role.permissions === undefined
          ? [...shippedRole(role.kind).permissions]
          : heldBy(role.permissions),
        role.kind ?? null,
        PERMISSION_LIST_VERSION,
        ...seed,
      ],
    )
    return id
  }

  /** What a venue role holds from now on. */
  async function setPermissions(roleId: string, permissions: readonly string[]): Promise<void> {
    await owner.query('update restro.roles set permissions = $3 where tenant_id = $1 and id = $2', [
      tenantId,
      roleId,
      heldBy(permissions),
    ])
  }

  /** The person holds this role at the venue (`null`: everywhere), beside any other they hold there. */
  async function holdAtVenue(staffMemberId: string, venueId: string | null, roleId: string) {
    await owner.query(
      `insert into restro.role_assignments
         (id, tenant_id, staff_member_id, venue_id, role_id, role_holder, source, actor, job_id)
       select $1, r.tenant_id, $2, $3, r.id, r.holder, $5, $6, $7 from restro.roles r where r.id = $4
       on conflict do nothing`,
      [newId('ra'), staffMemberId, venueId, roleId, ...seed],
    )
  }

  /** The sign-in is a shared tablet of the venue, with the shipped role, as pairing one leaves it. */
  async function tablet(venueId: string, sessionId: string, name = 'Bar tablet'): Promise<string> {
    const id = newId('dv')
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
       select $1, r.tenant_id, $2, $3, $4, r.id, r.holder, $6, $7, $8 from restro.roles r where r.id = $5
       on conflict do nothing`,
      [id, venueId, name, sessionId, await organizationRole('shared_tablet'), ...seed],
    )
    return id
  }

  return {
    tablet,
    personOf,
    organizationRole,
    holdEverywhere,
    leaveEverywhere,
    venueRole,
    setPermissions,
    holdAtVenue,
  }
}
