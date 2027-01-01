// Allergens from barsy's free-text characteristic (doc "Barsy to canonical mapping": key "Алергени"
// → `allergens`). D42: allergens are a plain data attribute (the 14 EU codes of core's ALLERGENS),
// shown when present. The words are read by core's one reader (`allergen-words.ts`, D220), which a
// person's file is read by too; an unknown one is a warning of the caller's and contributes nothing.
// What is barsy's own is where the text stands: the characteristic's key.

import { isAllergenDetailName } from '@restro/core'

import type { ArticleDetailsGroup } from '../read/schemas.ts'

export { type ParsedAllergens, parseAllergenText } from '@restro/core'

export interface AllergenKey {
  /** The characteristic key (`k102`), or null when the installation has none for allergens. */
  readonly key: string | null
  readonly ambiguous: boolean
  /** Every key whose name matched, sorted. */
  readonly candidates: readonly string[]
}

/**
 * The characteristic key that holds allergens. An explicit key from the configuration wins;
 * otherwise the key whose name is "Алергени" or "Allergens" (any case). If several match, the
 * lowest key is used and the result is flagged ambiguous.
 */
export function findAllergenKey(
  detailsTree: readonly ArticleDetailsGroup[],
  configured: string | undefined,
): AllergenKey {
  if (configured !== undefined)
    return { key: configured, ambiguous: false, candidates: [configured] }
  const found = new Set<string>()
  for (const group of detailsTree) {
    for (const [key, detail] of Object.entries(group.details)) {
      if (isAllergenDetailName(detail.detail_name)) found.add(key)
    }
  }
  const candidates = [...found].sort()
  return { key: candidates[0] ?? null, ambiguous: candidates.length > 1, candidates }
}
