// What a venue role holds today, said in the new permission list, and the way back (the permissions
// plan, §7). Until step 8 of the plan the fine permissions follow from the old ones by `today` on
// each entry, looking at everything a role holds together, because some need two at once.

import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey, type TodayRule } from '../../access'
import {
  holdsSongRightsOnly,
  holdsStaffRightsOnly,
  PERMISSIONS,
  type Permission,
} from '../permissions'

function ticksGive(rule: Extract<TodayRule, object>, held: readonly Permission[]): boolean {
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
  // The organisation's owner and admin, and Restro's team: never through a role at a venue.
  return false
}

/** The new permissions of a venue role that holds `held` today, in the list's order. */
export function newPermissionsOfRole(held: readonly Permission[]): PermissionKey[] {
  return PERMISSION_KEYS.filter((key) => roleHasToday(PERMISSION_LIST[key].today, held))
}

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
  const has = new Set(held)
  return PERMISSIONS.filter((old) => {
    const parts = BY_ITSELF.get(old) ?? []
    return parts.length > 0 && parts.every((key) => has.has(key))
  })
}
