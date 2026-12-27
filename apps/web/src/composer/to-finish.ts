// What is left to finish in a list of items (#1366, D217): the kinds of the line under a section's
// head, and which items each one holds. Pure. An item the POS no longer lists counts in none.
import type { Locale, NodeId } from '@restro/core'

import { isDropped } from './truth'
import type { ComposerIssue, ComposerItem, ComposerSection, ComposerView } from './view-model'

export type FinishKind = 'changed' | 'allergens' | 'ownname' | `translation:${Locale}`

/** The language of a translation kind. */
export const languageOfKind = (kind: FinishKind): Locale | null =>
  kind.startsWith('translation:') ? (kind.slice('translation:'.length) as Locale) : null

/**
 * What the item lacks in a language, whether or not guests see it. An item guests read under the
 * POS's own name misses no name in any language (D75): it has its own line.
 */
function missingIn(item: ComposerItem, locale: Locale | null): ComposerIssue[] {
  return [...item.issues, ...(item.hiddenGaps ?? [])].filter(
    (issue) =>
      issue.code === 'V7' &&
      issue.locale === locale &&
      !(item.nameFromTill && (issue.fieldKey ?? 'name') === 'name'),
  )
}

/** The languages in which a section has no title, neither ours nor the POS's. */
export function untitledIn(section: ComposerSection, locales: readonly Locale[]): Locale[] {
  const { names } = section
  return names ? locales.filter((locale) => !names.own[locale] && !names.pos[locale]) : []
}

function holds(item: ComposerItem, kind: FinishKind): boolean {
  if (isDropped(item.issues)) return false
  // The same cases as the review notice of the item panel: the POS changed a field the owner had replaced.
  if (kind === 'changed') return item.reviewFields.length > 0
  if (kind === 'allergens') return item.issues.some((issue) => issue.code === 'V4')
  // The POS has no guest name for it, so guests read its own (D75).
  if (kind === 'ownname') return item.nameFromTill
  return missingIn(item, languageOfKind(kind)).length > 0
}

export function isKind(view: ComposerView, itemId: NodeId, kind: FinishKind): boolean {
  const item = view.items[itemId]
  return item !== undefined && holds(item, kind)
}

/** The kinds that occur in `ids`, in the order of the line, each with its items in list order. */
export function finishKinds(
  view: ComposerView,
  ids: readonly NodeId[],
  shownLocales: readonly Locale[],
): { kind: FinishKind; ids: NodeId[] }[] {
  const kinds: FinishKind[] = [
    'changed',
    'allergens',
    ...shownLocales.map((locale): FinishKind => `translation:${locale}`),
    'ownname',
  ]
  return kinds
    .map((kind) => ({ kind, ids: ids.filter((id) => isKind(view, id, kind)) }))
    .filter((entry) => entry.ids.length > 0)
}

/** One thing left to finish on one item: the kind, and the field a press lands on. */
export interface FinishGap {
  readonly kind: FinishKind
  readonly field: string
  /** For "no name for guests": the languages whose name is still the POS's own. */
  readonly locales?: readonly Locale[]
}

/** The name first, then the description, then the rest as the resolver found them. */
const FIELD_ORDER = ['name', 'description']
const rank = (field: string) => {
  const at = FIELD_ORDER.indexOf(field)
  return at < 0 ? FIELD_ORDER.length : at
}

function fieldsOf(item: ComposerItem, kind: FinishKind): string[] {
  if (kind === 'allergens') return ['allergens']
  if (kind === 'ownname') return ['name']
  const fields =
    kind === 'changed'
      ? item.reviewFields
      : missingIn(item, languageOfKind(kind)).map((issue) => issue.fieldKey ?? 'name')
  return [...new Set(fields)].sort((a, b) => rank(a) - rank(b))
}

/**
 * True for a finding of the resolver that one of the item's "to finish" lines already says (#1371):
 * the panel does not say it a second time.
 */
export function coveredByFinish(
  issue: { readonly code: string; readonly fieldKey?: string; readonly locale?: Locale },
  gaps: readonly FinishGap[],
): boolean {
  const said = (kind: FinishKind, field: string | undefined) =>
    gaps.some((gap) => gap.kind === kind && gap.field === field)
  if (issue.code === 'V4') return said('allergens', issue.fieldKey)
  if (issue.code === 'V7') {
    // Guests read the POS's own name: the "no name for guests" line says what there is to say.
    if (issue.fieldKey === 'name' && said('ownname', 'name')) return true
    return said(`translation:${issue.locale as Locale}`, issue.fieldKey)
  }
  if (issue.code === 'stale_override') return said('changed', issue.fieldKey)
  return false
}

/** The item panel's lines (#1371): the kinds `finishKinds` counts the item under, field by field. */
export function finishGaps(
  view: ComposerView,
  itemId: NodeId,
  shownLocales: readonly Locale[],
): FinishGap[] {
  const item = view.items[itemId]
  if (!item) return []
  return finishKinds(view, [itemId], shownLocales).flatMap(({ kind }) =>
    fieldsOf(item, kind).map((field) =>
      kind === 'ownname' ? { kind, field, locales: item.nameFromTillIn } : { kind, field },
    ),
  )
}
