// What a language still lacks over all menus of a venue, and where "Translate" leads (#1374). Pure.
// What counts as missing is what the Studio's "To finish" line counts (./to-finish.ts, ./truth.ts),
// over the same view; each item, section and tag counts once, wherever it stands.
import { hasTextIn, type Locale, type LocalizedText, type NodeId, type TagId } from '@restro/core'

import { UNSORTED_KEY } from './dnd'
import { NAMES_PARAM, SECTION_PARAM, TAG_PARAM, UNTRANSLATED_PARAM } from './item-param'
import { SUBTAB_PARAM } from './subtabs'
import { isKind, untitledIn } from './to-finish'
import { isDropped, listedSections } from './truth'
import type { ComposerView } from './view-model'

export interface UntranslatedMenu {
  readonly menuId: NodeId
  /** Made without `shownLocales`, or with: the gaps of every language are read either way. */
  readonly view: ComposerView
}

export interface UntranslatedTag {
  readonly id: TagId
  readonly label: LocalizedText
  readonly archived: boolean
}

export type Landing =
  /** A section's list narrowed to the items; `null` = Unsorted. */
  | { readonly kind: 'items'; readonly menuId: NodeId; readonly sectionId: NodeId | null }
  | { readonly kind: 'section'; readonly menuId: NodeId; readonly sectionId: NodeId }
  | { readonly kind: 'tag'; readonly tagId: TagId }

export interface Untranslated {
  readonly items: number
  readonly sections: number
  readonly tags: number
  /** The first thing that lacks the language: an item, then a section's title, then a tag. */
  readonly landing: Landing | null
}

/** The languages a tag has no name in: guests who read in one of them do not see it (D220). */
export function lackingLanguages(
  tag: Pick<UntranslatedTag, 'label' | 'archived'>,
  locales: readonly Locale[],
): Locale[] {
  return tag.archived ? [] : locales.filter((locale) => !hasTextIn(tag.label, locale))
}

/** `menus` in the order the venue lists them, `tags` in the venue's order. */
export function untranslatedIn(
  menus: readonly UntranslatedMenu[],
  tags: readonly UntranslatedTag[],
  locale: Locale,
): Untranslated {
  const items = new Set<NodeId>()
  const sections = new Set<NodeId>()
  let inSection: Landing | null = null
  let inUnsorted: Landing | null = null
  let title: Landing | null = null
  for (const { menuId, view } of menus) {
    const lacking = (ids: readonly NodeId[]) => {
      const found = ids.filter((id) => isKind(view, id, `translation:${locale}`))
      for (const id of found) items.add(id)
      return found.length > 0
    }
    for (const { id } of listedSections(view)) {
      const section = view.sections[id]
      if (!section) continue
      if (lacking((view.placements[id] ?? []).map((placement) => placement.itemId))) {
        inSection ??= { kind: 'items', menuId, sectionId: id }
      }
      if (!isDropped(section.issues) && untitledIn(section, [locale]).length > 0) {
        sections.add(id)
        title ??= { kind: 'section', menuId, sectionId: id }
      }
    }
    if (lacking(view.unsortedIds)) inUnsorted ??= { kind: 'items', menuId, sectionId: null }
  }
  const unnamed = tags.filter((tag) => lackingLanguages(tag, [locale]).length > 0)
  const first = unnamed[0]
  return {
    items: items.size,
    sections: sections.size,
    tags: unnamed.length,
    landing: inSection ?? inUnsorted ?? title ?? (first ? { kind: 'tag', tagId: first.id } : null),
  }
}

/** The Studio's address for a landing. */
export function landingHref(venueId: string, landing: Landing, locale: Locale): string {
  const params = new URLSearchParams()
  if (landing.kind === 'tag') {
    params.set(SUBTAB_PARAM, 'tags')
    params.set(TAG_PARAM, landing.tagId)
  } else {
    params.set('menu', landing.menuId)
    params.set(SECTION_PARAM, landing.sectionId ?? UNSORTED_KEY)
    if (landing.kind === 'section') params.set(NAMES_PARAM, '1')
  }
  params.set(UNTRANSLATED_PARAM, locale)
  return `/venues/${venueId}/studio?${params}`
}
