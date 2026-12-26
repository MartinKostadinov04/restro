// A name in every language (#1366): what a save of the panel writes. Pure.
import type { Locale, LocalizedText } from '@restro/core'

const textIn = (names: LocalizedText, locale: Locale) => names[locale]?.trim() ?? ''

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
