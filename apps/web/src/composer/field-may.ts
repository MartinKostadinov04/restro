'use client'

// Which of an item's fields the person may change, each by its own permission (#1274). The server
// decides; this opens only the boxes it will take.
import { itemFieldKeys, type Locale } from '@restro/core'
import { createContext, useContext } from 'react'

import type { MenuKey } from '@/lib/held'

export type FieldMay = (fieldKey: string, locale?: Locale) => boolean

/** What `can` allows of one item's fields, in a venue whose main language is `main`. */
export function fieldMayOf(can: (key: MenuKey) => boolean, main: Locale): FieldMay {
  return (fieldKey, locale) => {
    const keys = itemFieldKeys(fieldKey, main, locale) as readonly MenuKey[]
    return keys.length > 0 && keys.every(can)
  }
}

/** True everywhere outside a screen that says otherwise. */
export const FieldMayContext = createContext<FieldMay>(() => true)

export const useFieldMay = (): FieldMay => useContext(FieldMayContext)
