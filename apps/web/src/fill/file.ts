// What the writer and the reader of a list share (D208; spec "The file").
import { type AttributeKey, LOCALES } from '@restro/core'
import { z } from 'zod'

import { FILL_KEYS, type FillKey } from './rows'

/** The columns of a list Restro writes that are only read: its picture, and the options of the POS. */
export const READ_COLUMNS = ['picture_now', 'options_now'] as const

/** A column of a list Restro writes: a row's cell, or one that is only read. */
export type FillColumn = FillKey | (typeof READ_COLUMNS)[number]

export const FILL_COLUMNS: readonly string[] = [...FILL_KEYS, ...READ_COLUMNS]

const ATTRIBUTE = '(attr_[0-9a-z]{24})\\.([a-z]{2}_[a-z]{2})'
const ATTRIBUTE_COLUMN = new RegExp(`^${ATTRIBUTE}$`, 'i')
/** The key of any column of a list Restro writes, in brackets, as part of a pattern. */
export const OWN_KEY = `\\[(?:${FILL_COLUMNS.join('|').replaceAll('.', '\\.')}|${ATTRIBUTE})\\]`

/**
 * The column of a list Restro writes that a key names, whatever its capital letters: one of an
 * attribute too, whichever venue has it.
 */
export function ourColumn(key: string): string | undefined {
  const [, attribute, language] = ATTRIBUTE_COLUMN.exec(key) ?? []
  if (attribute === undefined || language === undefined) {
    return FILL_COLUMNS.find((column) => column.toLowerCase() === key.toLowerCase())
  }
  const locale = LOCALES.find((one) => one.toLowerCase() === language.toLowerCase())
  return locale && `${attribute.toLowerCase()}.${locale}`
}

/** Whether a heading ends with the key of an attribute, or is one. */
export const isAttributeHeading = (heading: string): boolean =>
  ATTRIBUTE_COLUMN.test(/\[([^\]]+)\]\s*$/.exec(heading)?.[1] ?? heading.trim())

const MARKED = new RegExp(`^(.*\\[${ATTRIBUTE}\\])\\s+·\\s+[^\\[\\]]*$`, 'i')
/** A heading without the words Restro writes after the key of an attribute only staff see. */
export const unmarked = (heading: string): string => heading.replace(MARKED, '$1')

export const JSON_FORMAT = 'restro-fill'
export const JSON_VERSION = 1

/** The start of a cell a spreadsheet would run, behind any number of `'` marks. */
export const FORMULA = /^'*[=+\-@\t\r]/

const Rows = z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))

/** A list as it was given: cells of text, before any column means something. */
export interface FillTable {
  readonly headings: readonly string[]
  /** The rows under the headings that hold text, each as long as `headings`. */
  readonly rows: readonly (readonly string[])[]
  /** What a JSON list calls its attributes: a heading there is the key alone. */
  readonly named?: Readonly<Partial<Record<AttributeKey, string>>>
}

/** A JSON list as it is read back; `guide` and `languages` are there for whoever fills it in. */
export const JsonList = z
  .object({
    format: z.literal(JSON_FORMAT),
    version: z.literal(JSON_VERSION),
    items: Rows.optional(),
    sections: Rows.optional(),
    /** The names of the venue's attributes, by their keys. */
    attributes: z.record(z.string(), z.string()).optional().catch(undefined),
    /** Those only staff see: their names end with the words that say so. */
    staff_only: z.array(z.string()).optional().catch(undefined),
  })
  .refine(({ items, sections }) => items !== undefined || sections !== undefined)

/** `restro-menu-{venue}-{date}.xlsx`, `.csv` or `.json`; `day` is the venue's own day, `YYYY-MM-DD`. */
export function fillFileName(
  venueSlug: string,
  day: string,
  format: 'xlsx' | 'csv' | 'json',
): string {
  return `restro-menu-${venueSlug.replace(/[^A-Za-z0-9_-]/g, '-')}-${day}.${format}`
}
