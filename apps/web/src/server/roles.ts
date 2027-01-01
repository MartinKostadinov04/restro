// What a role in the organisation allows. Pure, so pages, server actions and tests share one
// answer. The role is the one the person holds for the whole organisation (`organizationRoleIn`,
// D212), never what Better Auth's member row says; anything that is not `owner` or `admin` grants
// nothing.

/** The roles that may connect barsy, change its credentials or settings, and start a sync. */
const INTEGRATION_MANAGERS: ReadonlySet<string> = new Set(['owner', 'admin'])

/** True for an owner or admin of the organisation. */
export function canManageIntegration(role: string | null | undefined): boolean {
  if (typeof role !== 'string') return false
  return role
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => INTEGRATION_MANAGERS.has(part))
}

/**
 * True for an owner of the organisation: the only role that may delete a venue or restore a
 * deleted one (D76). An admin renames and manages, but deleting is the owner's decision.
 */
export function canDeleteVenue(role: string | null | undefined): boolean {
  if (typeof role !== 'string') return false
  return role
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part === 'owner')
}

/**
 * True for an owner of the organisation: the only role that may change the organisation's name
 * and its address name (Settings › General, D91). Both reach every guest address, so it is the
 * owner's decision, like deleting a venue; admins and members see the values.
 */
export function canManageOrganization(role: string | null | undefined): boolean {
  return canDeleteVenue(role)
}

/**
 * True for an owner of the organisation: the only role that switches a venue's modules on and off
 * (D155, #461; D210), those the venue has access to. Restro's team works with this role in the
 * organisation it entered (D211), so it switches too; that it alone gives access is asked of the
 * session, never of a role. Admins and members read the switch.
 */
export function canSwitchModules(role: string | null | undefined): boolean {
  return canDeleteVenue(role)
}
