// Today's permissions of a role that is kept in the new list, for the checks that have not moved
// (the permissions plan, §7). The way there, which the migration used, is `src/access/today.ts`.

import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey, signInReaches } from '../../access'
import { holdsStaffRightsOnly, newPermissionsOfRole, ticksGive } from '../../access/today'
import { PERMISSIONS, type Permission } from '../permissions'

export { newPermissionsOfRole } from '../../access/today'

/** What each old permission turns into by itself, but for what follows from holding anything. */
const BY_ITSELF = new Map<Permission, readonly PermissionKey[]>(
  PERMISSIONS.map((old) => [
    old,
    PERMISSION_KEYS.filter((key) => {
      const { today } = PERMISSION_LIST[key]
      return typeof today === 'object' && ticksGive(today, [old])
    }),
  ]),
)

/**
 * Today's permissions of a role that holds these new ones, for a check that still asks the old
 * question. An old permission counts only when everything it turns into by itself is there: a role
 * with a part of it must not get the rest through an old check.
 */
export function oldPermissionsOfRole(held: readonly string[]): Permission[] {
  return withEveryPart(held, BY_ITSELF)
}

/** The part of what each of Staff's old permissions turns into that a tap reaches. */
const BY_TAP = new Map<Permission, readonly PermissionKey[]>(
  PERMISSIONS.filter((old) => holdsStaffRightsOnly([old])).map((old) => [
    old,
    newPermissionsOfRole([old]).filter((key) => signInReaches('tap', PERMISSION_LIST[key].signIn)),
  ]),
)

/**
 * The same for a shared tablet with nobody named, from the tablet's own role. Staff's rights are
 * the most it may show, as today, and only the parts a tap reaches are asked for: the rest needs a
 * PIN, by the new list and by the unmoved actions themselves (`quickOnSharedDevice`).
 */
export function oldPermissionsOfTablet(held: readonly string[]): Permission[] {
  return withEveryPart(held, BY_TAP)
}

function withEveryPart(
  held: readonly string[],
  partsOf: ReadonlyMap<Permission, readonly PermissionKey[]>,
): Permission[] {
  const has = new Set(held)
  return PERMISSIONS.filter((old) => {
    const parts = partsOf.get(old) ?? []
    return parts.length > 0 && parts.every((key) => has.has(key))
  })
}

/** Kinds of role that hold every old permission, `settings.codes` too, which turned into nothing. */
const HOLDS_EVERY_OLD_ONE: readonly (string | null)[] = ['owner', 'admin', 'venue_owner']

/** Today's permissions of these roles together, all held at one place. */
export function oldPermissionsOfRoles(
  roles: readonly { readonly kind: string | null; readonly keys?: readonly string[] }[],
): Permission[] {
  if (roles.some(({ kind }) => HOLDS_EVERY_OLD_ONE.includes(kind))) return [...PERMISSIONS]
  return oldPermissionsOfRole(roles.flatMap(({ keys }) => keys ?? []))
}
