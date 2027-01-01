// What a venue role holds today, said in the new permission list (the permissions plan, §7). Until
// step 8 of the plan the fine permissions follow from the old ones by `today` on each entry,
// looking at everything a role holds together, because some need two at once. The migration's own
// SQL and the check of what a role holds both come from here; the way back, for a check that has
// not moved, is in `service/access/convert.ts`.

import type { OldPermission, TodayRule } from './entry'
import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from './list'

/**
 * What staff hold: tables, pauses, alerts, sold out, the night's first sections (design §5) and
 * tonight's reservations — the arrivals, walk-ins and waiting list of whoever is on the floor.
 *
 * `sold_out` is staff’s because of D147: whoever reviews orders may mark an item sold out, and
 * at 01:00 that is the bartender holding the empty bottle, not a manager. It reaches a venue
 * that has never edited its Staff role; on an edited one the owner finds it unticked (#366).
 */
export const STAFF_PERMISSIONS: readonly OldPermission[] = [
  'tables.open_close',
  'tables.resume',
  'ordering.pause',
  'alerts.answer',
  'sold_out',
  'night.view',
  'reservations.tonight',
]

/**
 * True when what a person holds at a venue is the Staff default role's rights or fewer, and not
 * none: the account a bar tablet signs in with (RR-O35, Martin 11-06: "a staff-only account"). An
 * owner or admin of the organisation holds every permission and a manager more than staff (the
 * money alerts and the tips, RR-92), so none of them is one; nor is an account with no role here.
 *
 * The ceiling is what Restro ships as staff, not what the venue's Staff role holds today (#366):
 * a venue that edits Staff to hold less still sets up its tablet, and one that edits it to hold
 * more cannot widen this door by doing so. Only tightens (D67).
 */
export function holdsStaffRightsOnly(held: Iterable<string>): boolean {
  const staff = new Set<string>(STAFF_PERMISSIONS)
  let any = false
  for (const permission of held) {
    if (!staff.has(permission)) return false
    any = true
  }
  return any
}

/**
 * What a DJ's own sign-in may hold (D171, #526): the song queue, and the ordering pause the door
 * to new requests reuses. A venue gives these to the role its DJ signs in with.
 */
const DJ_PERMISSIONS: readonly OldPermission[] = ['songs.queue', 'ordering.pause']

/**
 * True when what a person holds at a venue is the song queue and nothing beyond the DJ's own
 * rights (`DJ_PERMISSIONS`): "a DJ account sees the queue and never a bill" (#526). Such a sign-in
 * opens the DJ's screen and no other. A role with any other right, a manager's among them, is not
 * one, so the ceiling only ever tightens (D67).
 */
export function holdsSongRightsOnly(held: Iterable<string>): boolean {
  const allowed = new Set<string>(DJ_PERMISSIONS)
  let queue = false
  for (const permission of held) {
    if (!allowed.has(permission)) return false
    if (permission === 'songs.queue') queue = true
  }
  return queue
}

/** Whether these old permissions give a permission that follows from ticks. */
export function ticksGive(
  rule: Extract<TodayRule, object>,
  held: readonly OldPermission[],
): boolean {
  const has = (key: OldPermission) => held.includes(key)
  return 'anyOf' in rule ? rule.anyOf.some(has) : rule.allOf.every(has)
}

/**
 * True when a role holds nothing beyond the Staff role and the DJ's queue, so it opens neither the
 * Studio nor the settings (the plan's first named loss: today Staff with the queue ticked opens
 * both by accident). `settings.songs` is not of these: its settings page must still open.
 */
function staffAndQueueOnly(held: readonly OldPermission[]): boolean {
  return held.every((key) => key === 'songs.queue' || holdsStaffRightsOnly([key]))
}

/** Whether a venue role that holds `held` has a permission with this rule today. */
function roleHasToday(rule: TodayRule, held: readonly OldPermission[]): boolean {
  if (typeof rule === 'object') return ticksGive(rule, held)
  if (rule === 'beyond_staff') return held.length > 0 && !staffAndQueueOnly(held)
  if (rule === 'not_only_dj') return held.length > 0 && !holdsSongRightsOnly(held)
  // The organisation's owner and admin, a venue's Owner by its kind, and Restro's team: never
  // through what a role at a venue has ticked.
  return false
}

/** The new permissions of a venue role that holds `held` today, in the list's order. */
export function newPermissionsOfRole(held: readonly OldPermission[]): PermissionKey[] {
  return PERMISSION_KEYS.filter((key) => roleHasToday(PERMISSION_LIST[key].today, held))
}
