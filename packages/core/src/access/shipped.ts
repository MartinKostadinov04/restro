import type { ShippedPersonRole, ShippedRole } from './entry'
import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from './list'
import { TABLET_PERMISSIONS } from './ways-in'

/** What a shipped role is called when it is made. The club may rename any but Owner. */
const NAMES: Record<ShippedRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  venue_owner: 'Owner',
  manager: 'Manager',
  staff: 'Staff',
  shared_tablet: 'Shared tablet',
}

const heldBy = (kind: ShippedPersonRole): readonly PermissionKey[] =>
  PERMISSION_KEYS.filter((key) => {
    const roles: readonly ShippedPersonRole[] = PERMISSION_LIST[key].roles
    return roles.includes(kind)
  })

/**
 * A role as Restro ships it (D212): what its row is made with. The permissions come from the
 * permission list and, for the shared tablet, from what a tablet may do with nobody named.
 */
export function shippedRole(kind: ShippedRole): {
  readonly kind: ShippedRole
  readonly name: string
  readonly permissions: readonly PermissionKey[]
} {
  return {
    kind,
    name: NAMES[kind],
    permissions: kind === 'shared_tablet' ? TABLET_PERMISSIONS : heldBy(kind),
  }
}
