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

/**
 * True for the roles that may edit the menu (Martin 11-06, RR-70): an owner or admin. Every write of
 * the composer, its tags and payment modes, the item sheet and a photo upload asks here first; a
 * plain member, whatever their role at a venue, reads the menu but changes nothing in it. The guest
 * features and the Design tab ask `canManageIntegration`, and publishing asks
 * `canPublishMenu`.
 */
export function canEditMenu(role: string | null | undefined): boolean {
  return canManageIntegration(role)
}

/**
 * True for the roles that may publish a menu, or roll it back to an earlier version (brief
 * S3-01b): an owner or admin, like the integration.
 */
export function canPublishMenu(role: string | null | undefined): boolean {
  return canManageIntegration(role)
}

/**
 * True for the roles that may mark items sold out tonight, or take the mark off (brief S3-08,
 * D46), at every venue: an owner or admin. Whoever opens one venue's Studio and holds the right
 * there marks too (`marksSoldOutInStudio`); Waiters do not use our admin.
 */
export function canMarkSoldOut(role: string | null | undefined): boolean {
  return canManageIntegration(role)
}
