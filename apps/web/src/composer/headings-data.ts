// What the Studio's list of the POS's headings of options draws (#1447): each heading once, with
// the venue's translation and the languages it is for. Pure.
import {
  hasTextIn,
  type Locale,
  type LocalizedText,
  type MenuDocument,
  type NodeId,
  type OptionHeading,
  posHeadings,
  type ResolvedMenu,
} from '@restro/core'

import { namedForGuests } from './name-hint'

export interface HeadingRow {
  /** The heading as the POS writes it: what the translation is kept by. */
  readonly words: string
  /** The POS's own text per language. */
  readonly posText: LocalizedText
  /** The venue's translations. */
  readonly label: LocalizedText
  /** The venue's languages the POS gives no text in: the ones a translation is for. */
  readonly open: readonly Locale[]
  /** Of those, the ones in which some group has no name of its own either. */
  readonly lacking: readonly Locale[]
  /**
   * What guests reading a language see while it has no translation. Where the groups differ, the
   * POS's words while one of them still shows those.
   */
  readonly guestsRead: LocalizedText
}

/**
 * The headings of the items the Tags view lists, by their words. One the POS gives in every
 * language of the venue has nothing to translate and is left out.
 */
export function buildHeadingRows(
  menus: readonly {
    readonly doc: MenuDocument
    readonly resolved: Pick<ResolvedMenu, 'modifierGroups'>
  }[],
  translations: readonly OptionHeading[],
  listed: ReadonlySet<NodeId>,
  locales: readonly Locale[],
): HeadingRow[] {
  const labels = new Map(translations.map(({ words, label }) => [words, label]))
  const rows = new Map<string, HeadingRow>()
  const [main] = locales
  for (const { doc, resolved } of menus) {
    const itemOf = new Map(doc.nodes.map(({ id, parentId }) => [id, parentId]))
    for (const [groupId, { words, text }] of posHeadings(doc)) {
      const itemId = itemOf.get(groupId)
      if (itemId == null || !listed.has(itemId)) continue
      const name = resolved.modifierGroups[groupId]?.fields.name?.value
      const row = rows.get(words)
      const label = labels.get(words) ?? {}
      const guestsRead = (locale: Locale): string => {
        const before = row?.guestsRead[locale]
        // A group with a name of its own in this language is not the one a translation is for.
        if (before !== undefined && hasTextIn(name, locale)) return before
        const others = { ...label, [locale]: '' }
        const own = (name ?? {}) as LocalizedText
        const read = namedForGuests(locale, main ?? locale, locales, own, others) ?? words
        return before !== undefined && row?.lacking.includes(locale) && read !== words
          ? before
          : read
      }
      const among = (before: readonly Locale[] | undefined, lacks: (locale: Locale) => boolean) =>
        locales.filter((locale) => before?.includes(locale) || lacks(locale))
      rows.set(words, {
        words,
        posText: { ...text, ...row?.posText },
        label,
        open: among(row?.open, (locale) => !hasTextIn(text, locale)),
        lacking: among(row?.lacking, (locale) => !hasTextIn(name, locale)),
        guestsRead: Object.fromEntries(locales.map((locale) => [locale, guestsRead(locale)])),
      })
    }
  }
  return [...rows.values()]
    .filter(({ open }) => open.length > 0)
    .sort((a, b) => a.words.localeCompare(b.words, 'bg'))
}

/** The languages in which guests read the heading in another one. */
export function untranslatedLanguages(
  { label, lacking }: Pick<HeadingRow, 'label' | 'lacking'>,
  shownLocales: readonly Locale[],
): Locale[] {
  return shownLocales.filter((locale) => lacking.includes(locale) && !hasTextIn(label, locale))
}

/** The languages the person may translate the heading into: the main one has its own permission. */
export function translatableLanguages(
  { open }: Pick<HeadingRow, 'open'>,
  main: Locale | undefined,
  may: { readonly main: boolean; readonly others: boolean },
): Locale[] {
  return open.filter((locale) => (locale === main ? may.main : may.others))
}
