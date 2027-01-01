'use client'

import { type FillListName, fillKindOf } from '@restro/core'
// What a column means and what a cell fills in, in the admin's words (D208).
import { useLocale, useTranslations } from 'next-intl'

import { languageName } from '@/composer/item-sheet-support'

import type { FillKey } from './rows'

/**
 * A column's meaning, with what it does. `asField`: the field alone, as step 3 names it, which
 * differs for a picture only (a column names its file). `list`: in a list of sections, what finds a
 * row finds a section.
 */
export function useFieldName(): (key: FillKey, asField?: boolean, list?: FillListName) => string {
  const t = useTranslations('fill')
  const locale = useLocale()
  return (key, asField = false, list = 'items') => {
    const { kind, locale: language } = fillKindOf(key) ?? {}
    if (kind === undefined) return key
    if (kind.languages) {
      return t(`meaning.${kind.key}`, {
        language: language === undefined ? '' : languageName(language, locale),
      })
    }
    if (list === 'sections' && kind.key === 'section') return t('meaning.sectionFinds')
    if (list === 'sections' && kind.key === 'code') return t('file.code')
    return asField && kind.key === 'picture' ? t('picture') : t(`meaning.${kind.key}`)
  }
}
