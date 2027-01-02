// What a tick brings along (`needs` in `list.ts`): adding a permission adds what its screen needs, and
// taking one out takes out what needs it, all the way down. The roles page names those and the
// command writes them, from the same answer. Pure: no I/O.

import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from './list'

const needsOf = (key: PermissionKey): readonly string[] => PERMISSION_LIST[key].needs

/**
 * What a stored role counts for. The night's money shows the tips in its totals, so it counts only
 * in a role that has the tips too. A role stored with the one alone, from before it needed the other,
 * is read without it, and the next save of that role writes it so; it never gains the tips.
 */
export function countedKeys(stored: readonly string[]): readonly string[] {
  return stored.includes('records.money') && !stored.includes('records.tips')
    ? stored.filter((key) => key !== 'records.money')
    : stored
}

/** These permissions and everything they need, in the list's order. */
export function withNeeds(keys: Iterable<PermissionKey>): PermissionKey[] {
  const all = new Set<string>(keys)
  for (const key of all) for (const needed of needsOf(key as PermissionKey)) all.add(needed)
  return PERMISSION_KEYS.filter((key) => all.has(key))
}

/** These permissions and everything that needs them, in the list's order. */
export function withDependents(keys: Iterable<PermissionKey>): PermissionKey[] {
  const all = new Set<string>(keys)
  for (const gone of all) {
    for (const key of PERMISSION_KEYS) if (needsOf(key).includes(gone)) all.add(key)
  }
  return PERMISSION_KEYS.filter((key) => all.has(key))
}

/**
 * A change to a role's permissions, with what goes along; null when it asks for both at once.
 * `exactly`: nothing goes along, for an Undo, which puts back a role as it was. Roles from before the
 * list may hold a permission without what it needs, so the way back is not always the same walk.
 */
export function changedKeys(
  held: readonly string[],
  change: { readonly add: readonly PermissionKey[]; readonly remove: readonly PermissionKey[] },
  exactly = false,
): {
  readonly keys: PermissionKey[]
  readonly added: PermissionKey[]
  readonly removed: PermissionKey[]
  /** Of those, the ones that came along. */
  readonly alsoAdded: PermissionKey[]
  readonly alsoRemoved: PermissionKey[]
} | null {
  const adds: readonly PermissionKey[] = exactly ? change.add : withNeeds(change.add)
  const removes: readonly PermissionKey[] = exactly ? change.remove : withDependents(change.remove)
  if (adds.some((key) => removes.includes(key))) return null
  const added = adds.filter((key) => !held.includes(key))
  const removed = removes.filter((key) => held.includes(key))
  return {
    keys: PERMISSION_KEYS.filter(
      (key) => (held.includes(key) && !removed.includes(key)) || added.includes(key),
    ),
    added,
    removed,
    alsoAdded: added.filter((key) => !change.add.includes(key)),
    alsoRemoved: removed.filter((key) => !change.remove.includes(key)),
  }
}
