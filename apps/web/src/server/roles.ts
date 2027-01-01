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
