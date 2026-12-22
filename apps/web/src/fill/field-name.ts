'use client'

// What a column means and what a cell fills in, in the admin's words (D208).
import { useLocale, useTranslations } from 'next-intl'

import { languageName } from '@/composer/item-sheet-support'

import type { FillKey } from './rows'

/**
 * `meaning`: the column's meaning, with what it does; `field`: the field alone, as step 3 names it
 * (the same words for a description and a portion, the only ones step 3 has).
 */
export function useFieldName(): (key: FillKey) => string {
  const t = useTranslations('fill')
  const locale = useLocale()
  return (key) => {
    const [field, language] = key.split('.') as [string, string | undefined]
    if (field === 'description') {
      return t('meaning.description', {
        language: languageName(language as Parameters<typeof languageName>[0], locale),
      })
    }
    return t(`meaning.${field as 'name' | 'code' | 'section' | 'price' | 'portion'}`)
  }
}
