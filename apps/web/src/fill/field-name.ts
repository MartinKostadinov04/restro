'use client'

// What a column means and what a cell fills in, in the admin's words (D208).
import { useLocale, useTranslations } from 'next-intl'

import { languageName } from '@/composer/item-sheet-support'

import type { FillKey } from './rows'

type FillField = 'name' | 'code' | 'section' | 'price' | 'portion' | 'picture'

/**
 * A column's meaning, with what it does. `asField`: the field alone, as step 3 names it, which
 * differs for a picture only (a column names its file).
 */
export function useFieldName(): (key: FillKey, asField?: boolean) => string {
  const t = useTranslations('fill')
  const locale = useLocale()
  return (key, asField = false) => {
    const [field, language] = key.split('.') as [string, string | undefined]
    if (field === 'description' || field === 'alt') {
      return t(`meaning.${field}`, {
        language: languageName(language as Parameters<typeof languageName>[0], locale),
      })
    }
    return asField && field === 'picture' ? t('picture') : t(`meaning.${field as FillField}`)
  }
}
