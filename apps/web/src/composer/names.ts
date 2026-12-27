// A name in every language (#1366): what a save of the panel writes. Pure.
import type { Locale, LocalizedText } from '@restro/core'

import type { NodeNames } from '@/server/composer/structure'

import type { ComposerIssue } from './view-model'

const textIn = (names: LocalizedText, locale: Locale) => names[locale]?.trim() ?? ''

/** True for the reminder that an item or a section has no name in the main language (D218). */
export const lacksMainName = (
  issue: Pick<ComposerIssue, 'fieldKey' | 'locale'> & { readonly code: string },
  main: Locale | undefined,
): boolean =>
  issue.code === 'V7' &&
  main !== undefined &&
  issue.locale === main &&
  (issue.fieldKey === 'name' || issue.fieldKey === 'title')

/** The stored names once `title` is written in `locale`: the POS's own text stores none (D64). */
export function namesAfter(names: NodeNames, locale: Locale, title: string): NodeNames {
  const { [locale]: _before, ...rest } = names.own
  const text = title.trim()
  return { own: text === names.pos[locale] ? rest : { ...rest, [locale]: text }, pos: names.pos }
}

/** Whether two readings of a name hold the same text, ours and the POS's. */
export const sameNames = (a: NodeNames, b: NodeNames): boolean =>
  changedNames(a.own, b.own).length === 0 && changedNames(a.pos, b.pos).length === 0

/** The languages in which `next` differs from our own stored names. */
export function changedNames(before: LocalizedText, next: LocalizedText): Locale[] {
  const locales = new Set([...Object.keys(before), ...Object.keys(next)] as Locale[])
  return [...locales].filter((locale) => textIn(before, locale) !== textIn(next, locale))
}

/**
 * The rename that gives `locales` the names in `next`. An emptied language is cleared, or, where
 * the POS has a text of its own, given that text: saying it again is what removes ours (D64).
 */
export function namesWrite(
  locales: readonly Locale[],
  next: LocalizedText,
  pos: LocalizedText,
): { title: LocalizedText; clear?: Locale[] } {
  const title: LocalizedText = {}
  const clear: Locale[] = []
  for (const locale of locales) {
    const text = textIn(next, locale) || textIn(pos, locale)
    if (text === '') clear.push(locale)
    else title[locale] = text
  }
  return clear.length === 0 ? { title } : { title, clear }
}
