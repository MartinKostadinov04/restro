// The reference an override keeps (doc "Overrides and staleness", #1378): the till's value a person
// has looked at. The editors plan with it and `apply()` stores it, so both ask this one function.

import type { FieldType } from './field-types/catalog'
import type { Locale, LocalizedText } from './locales'

/** What a save over a till value knows about its reference. */
export interface OverrideBasisInput {
  readonly type: FieldType
  /** The reference stored now: null when it is unknown, undefined when no override stands. */
  readonly stored: unknown
  /** The till's whole value the person saw: the write's `basis`. */
  readonly seen: unknown
  /** The languages the person changed; undefined when the save settles the whole field. */
  readonly locales: readonly Locale[] | undefined
}

/**
 * The reference to store with an override. A text with languages takes the till's value only for
 * the languages changed (none where the till has none) and keeps the stored reference of every
 * other language; an unknown reference stays unknown for them, so the field stays marked. With no
 * language changed the stored reference stays as it is, for a field of any type. A first override,
 * a save without a list, and a field without languages take the whole value seen.
 */
export function overrideBasis({ type, stored, seen, locales }: OverrideBasisInput): unknown {
  if (locales === undefined || stored === undefined) return seen
  if (locales.length === 0) return stored
  if (type !== 'localized_text') return seen
  const next: LocalizedText = { ...((stored ?? {}) as LocalizedText) }
  for (const locale of locales) {
    const text = ((seen ?? {}) as LocalizedText)[locale]
    if (text === undefined) delete next[locale]
    else next[locale] = text
  }
  return next
}
