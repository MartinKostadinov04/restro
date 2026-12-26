// What is left to finish in a list of items (#1366, D217): the kinds of the line under a section's
// head, and which items each one holds. Pure. An item the POS no longer lists counts in none.
import type { Locale, NodeId } from '@restro/core'

import { isDropped } from './truth'
import type { ComposerItem, ComposerView } from './view-model'

export type FinishKind = 'changed' | 'allergens' | 'ownname' | `translation:${Locale}`

/** The language of a translation kind. */
export const languageOfKind = (kind: FinishKind): Locale | null =>
  kind.startsWith('translation:') ? (kind.slice('translation:'.length) as Locale) : null

function holds(item: ComposerItem, kind: FinishKind): boolean {
  if (isDropped(item.issues)) return false
  // The same cases as the review badge: the POS changed a field the owner had replaced.
  if (kind === 'changed') return item.reviewFields.length > 0
  if (kind === 'allergens') return item.issues.some((issue) => issue.code === 'V4')
  // The POS has no guest name for it, so guests read its own (D75).
  if (kind === 'ownname') return item.nameFromTill
  const locale = languageOfKind(kind)
  return item.issues.some((issue) => issue.code === 'V7' && issue.locale === locale)
}

export function isKind(view: ComposerView, itemId: NodeId, kind: FinishKind): boolean {
  const item = view.items[itemId]
  return item !== undefined && holds(item, kind)
}

/** The kinds that occur in `ids`, in the order of the line, each with its items in list order. */
export function finishKinds(
  view: ComposerView,
  ids: readonly NodeId[],
  otherLocales: readonly Locale[],
  /** Kept with no item: the kind the list is narrowed to stays until it is pressed again. */
  keep: FinishKind | null = null,
): { kind: FinishKind; ids: NodeId[] }[] {
  const kinds: FinishKind[] = [
    'changed',
    'allergens',
    ...otherLocales.map((locale): FinishKind => `translation:${locale}`),
    'ownname',
  ]
  return kinds
    .map((kind) => ({ kind, ids: ids.filter((id) => isKind(view, id, kind)) }))
    .filter((entry) => entry.ids.length > 0 || entry.kind === keep)
}
