// The old roles as the new list, and back: how the migration converted them (the permissions plan,
// §7). Test code only, beside `list.ts`.

import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey, signInReaches } from '../../access'
import {
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  PERMISSIONS,
  type Permission,
  TODAY,
  type TodayRule,
} from './list'

/** Whether these old permissions give a permission that follows from ticks. */
export function ticksGive(rule: Extract<TodayRule, object>, held: readonly Permission[]): boolean {
  const has = (key: Permission) => held.includes(key)
  return 'anyOf' in rule ? rule.anyOf.some(has) : rule.allOf.every(has)
}

/**
 * True when a role holds nothing beyond the Staff role and the DJ's queue, so it opens neither the
 * Studio nor the settings (the plan's first named loss: today Staff with the queue ticked opens
 * both by accident). `settings.songs` is not of these: its settings page must still open.
 */
function staffAndQueueOnly(held: readonly Permission[]): boolean {
  return held.every((key) => key === 'songs.queue' || holdsStaffRightsOnly([key]))
}

/** Whether a venue role that holds `held` has a permission with this rule today. */
function roleHasToday(rule: TodayRule, held: readonly Permission[]): boolean {
  if (typeof rule === 'object') return ticksGive(rule, held)
  if (rule === 'beyond_staff') return held.length > 0 && !staffAndQueueOnly(held)
  if (rule === 'not_only_dj') return held.length > 0 && !holdsSongRightsOnly(held)
  // The organisation's owner and admin, a venue's Owner by its kind, and Restro's team: never
  // through what a role at a venue has ticked.
  return false
}

/** The new permissions of a venue role that holds `held` today, in the list's order. */
export function newPermissionsOfRole(held: readonly Permission[]): PermissionKey[] {
  return PERMISSION_KEYS.filter((key) => {
    const rule = TODAY[key]
    return rule !== undefined && roleHasToday(rule, held)
  })
}

/** What each old permission turns into by itself, but for what follows from holding anything. */
const BY_ITSELF = new Map<Permission, readonly PermissionKey[]>(
  PERMISSIONS.map((old) => [
    old,
    PERMISSION_KEYS.filter((key) => {
      const today = TODAY[key]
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

/**
 * What one role of today's holds of the old permissions. The Owner role is fixed and holds every one.
 * The Admin and a venue's own Owner role hold what their row says. `settings.codes` was theirs alone
 * and turned into nothing, so it goes with a row that still has all the others.
 */
function oldPermissionsOfKind(kind: string | null, keys: readonly string[]): Permission[] {
  if (kind === 'owner') return [...PERMISSIONS]
  const held = oldPermissionsOfRole(keys)
  if (kind !== 'admin' && kind !== 'venue_owner') return held
  return PERMISSIONS.every((old) => old === 'settings.codes' || held.includes(old))
    ? [...PERMISSIONS]
    : held
}

/** Today's permissions of these roles together, all held at one place. */
export function oldPermissionsOfRoles(
  roles: readonly { readonly kind: string | null; readonly keys?: readonly string[] }[],
): Permission[] {
  const together = new Set([
    ...oldPermissionsOfRole(roles.flatMap(({ keys }) => keys ?? [])),
    ...roles.flatMap(({ kind, keys }) => oldPermissionsOfKind(kind, keys ?? [])),
  ])
  return PERMISSIONS.filter((old) => together.has(old))
}
