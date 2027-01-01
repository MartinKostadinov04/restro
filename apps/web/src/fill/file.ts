// What the writer and the reader of a list share (D208; spec "The file").
import { z } from 'zod'

import { FILL_KEYS, type FillKey } from './rows'

/** The columns of a list Restro writes that are only read: its picture, and the options of the POS. */
export const READ_COLUMNS = ['picture_now', 'options_now'] as const

/** A column of a list Restro writes: a row's cell, or one that is only read. */
export type FillColumn = FillKey | (typeof READ_COLUMNS)[number]

export const FILL_COLUMNS: readonly string[] = [...FILL_KEYS, ...READ_COLUMNS]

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
}

/** A JSON list as it is read back; `guide` and `languages` are there for whoever fills it in. */
export const JsonList = z
  .object({
    format: z.literal(JSON_FORMAT),
    version: z.literal(JSON_VERSION),
    items: Rows.optional(),
    sections: Rows.optional(),
  })
  .refine(({ items, sections }) => items !== undefined || sections !== undefined)

/** `restro-menu-{venue}-{date}.csv` or `.json`; `day` is the venue's own day, `YYYY-MM-DD`. */
export function fillFileName(venueSlug: string, day: string, format: 'csv' | 'json'): string {
  return `restro-menu-${venueSlug.replace(/[^A-Za-z0-9_-]/g, '-')}-${day}.${format}`
}
