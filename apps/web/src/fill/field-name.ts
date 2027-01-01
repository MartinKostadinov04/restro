'use client'

import { type FillListName, fillKindOf, isAttributeKey, type Locale } from '@restro/core'
// What a column means and what a cell fills in, in the admin's words (D208).
import { useLocale, useTranslations } from 'next-intl'

import { languageName } from '@/composer/item-sheet-support'
import { pickLocalized } from '@/fields/localized'

import type { FillAttribute, FillKey } from './rows'

/** What a cell, or a column, is called on the page. */
export type FieldName = ReturnType<typeof useFieldName>

/** The attributes a column may be of, with their names. */
export type NamedAttributes = readonly Pick<FillAttribute, 'key' | 'label'>[]
const NO_ATTRIBUTES: NamedAttributes = []

/**
 * A column's meaning, with what it does. `asField`: the field alone, as step 3 names it, which
 * differs for a picture only (a column names its file). `list`: in a list of sections, what finds a
 * row finds a section. An attribute is called what the venue calls it in its `main` language.
 */
export function useFieldName(
  attributes: NamedAttributes = NO_ATTRIBUTES,
  main: Locale = 'bg_BG',
): (
  key: FillKey,
  asField?: boolean,
  list?: FillListName,
  /** Others than those the page shows. */
  among?: { readonly attributes: NamedAttributes; readonly main: Locale },
) => string {
  const t = useTranslations('fill')
  const locale = useLocale()
  return (key, asField = false, list = 'items', among = { attributes, main }) => {
    const { kind, locale: language } = fillKindOf(key) ?? {}
    if (kind === undefined) return key
    const inLanguage = language === undefined ? '' : languageName(language, locale)
    const named = kind.key
    if (isAttributeKey(named)) {
      const label = among.attributes.find((one) => one.key === named)?.label ?? {}
      return `${pickLocalized(label, among.main) ?? t('newAttribute')}, ${inLanguage}`
    }
    if (kind.languages) return t(`meaning.${named}`, { language: inLanguage })
    if (list === 'sections' && kind.key === 'section') return t('meaning.sectionFinds')
    if (list === 'sections' && kind.key === 'code') return t('file.code')
    return asField && kind.key === 'picture' ? t('picture') : t(`meaning.${kind.key}`)
  }
}
