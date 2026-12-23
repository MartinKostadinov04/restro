// The result of comparing a menu's draft with its published version, kept in this web server's
// memory for the venue header (#1203): no stored value covers everything a draft hangs on, and
// building it on every draw reads the whole menu and its published body. One entry per menu, keyed
// by the organisation first and replaced when its stamp moves; bounded, oldest out. A restart
// empties it. Publishing never reads it.

/** How many menus' results one server keeps. */
export const COMPARISONS_KEPT = 200

export interface MenuKey {
  readonly tenantId: string
  readonly venueId: string
  readonly menuId: string
}

export interface ComparisonMemory<V> {
  /** The result kept for the menu, if it was made under `stamp`. */
  kept(menu: MenuKey, stamp: string): V | undefined
  keep(menu: MenuKey, stamp: string, value: V): void
}

export function comparisonMemory<V>(limit = COMPARISONS_KEPT): ComparisonMemory<V> {
  // A Map keeps its keys in the order they were set: the first is the oldest.
  const entries = new Map<string, { readonly stamp: string; readonly value: V }>()
  const keyOf = (menu: MenuKey) => JSON.stringify([menu.tenantId, menu.venueId, menu.menuId])
  return {
    kept(menu, stamp) {
      const entry = entries.get(keyOf(menu))
      return entry?.stamp === stamp ? entry.value : undefined
    },
    keep(menu, stamp, value) {
      const key = keyOf(menu)
      entries.delete(key)
      entries.set(key, { stamp, value })
      for (const oldest of entries.keys()) {
        if (entries.size <= limit) break
        entries.delete(oldest)
      }
    },
  }
}
