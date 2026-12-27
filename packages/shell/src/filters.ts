// The guest's menu filter (diet and tags), one rule for everybody who asks "does this item match":
// the face that draws the guest page, and the Studio's try-it sheet (D217). Pure.

/** What the guest has switched on in the filter sheet. */
export interface Filters {
  readonly dietary: ReadonlySet<string>
  readonly tags: ReadonlySet<string>
}

/** The part of an item the rule reads (a `ViewItem` has it). */
export interface FilterableItem {
  readonly dietary: readonly { readonly code: string }[]
  readonly tags: readonly { readonly id: string }[]
}

/**
 * Whether an item passes the filters. Dietary labels are requirements (a vegan and gluten-free
 * choice needs both); tags are alternatives (an item with any chosen tag passes).
 */
export function matchesFilters(item: FilterableItem, filters: Filters): boolean {
  for (const code of filters.dietary) {
    if (!item.dietary.some((label) => label.code === code)) return false
  }
  if (filters.tags.size > 0 && !item.tags.some((tag) => filters.tags.has(tag.id))) return false
  return true
}
