// How many names guests would read in another language if they chose this one (D218): asked before
// a language becomes the main one, and told when a language is switched on. Pure.

import type { NodeId } from '../ids'
import type { Locale } from '../locales'
import type { ResolvedField, ResolvedMenu, ResolvedSection } from './types'

/**
 * True if some language of the resolved name takes its text from the till. A name is the till's
 * own, standing in for a missing public one (D75), when two things hold: the stored name was
 * mapped from a record with no public name (the connector knows), and this. A name typed here is
 * an override, so its language no longer reads `till` and the warning goes, while a translation in
 * a language the till has no text for takes nothing away: the till's own name is still shown in
 * the language it has.
 */
export function tillTextShown(field: Pick<ResolvedField, 'locales'> | undefined): boolean {
  return Object.values(field?.locales ?? {}).some((locale) => locale.provenance === 'till')
}

/** Whether a resolved localized text has something to read in the language. */
function hasTextIn(field: ResolvedField | undefined, locale: Locale): boolean {
  const value = field?.value as Partial<Record<Locale, string>> | null | undefined
  return (value?.[locale] ?? '').trim() !== ''
}

/**
 * The items and sections guests see, in all the given menus together, that have no name in the
 * language; each counts once. An item in `tillOwnNames` that guests read under the till's own
 * internal name (D75) does not count, and names of choice groups and options never do.
 */
export function missingNames(
  menus: readonly ResolvedMenu[],
  locale: Locale,
  tillOwnNames: ReadonlySet<NodeId>,
): number {
  const missing = new Set<NodeId>()
  for (const menu of menus) {
    const visit = (section: ResolvedSection) => {
      if (!section.visible) return
      if (!hasTextIn(section.fields.title, locale)) missing.add(section.id)
      for (const id of section.itemIds) {
        const item = menu.items[id]
        if (item === undefined || !item.visible || hasTextIn(item.fields.name, locale)) continue
        if (!tillOwnNames.has(id) || !tillTextShown(item.fields.name)) missing.add(id)
      }
      section.children.forEach(visit)
    }
    menu.sections.forEach(visit)
  }
  return missing.size
}
