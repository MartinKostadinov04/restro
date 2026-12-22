// What the writer and the reader of a list share (D208; spec "The file").
import { z } from 'zod'

import { FILL_KEYS, type FillKey } from './rows'

/** A column of a list Restro writes: a row's cell, or `picture_now`, which is only read. */
export type FillColumn = FillKey | 'picture_now'

export const FILL_COLUMNS: readonly string[] = [...FILL_KEYS, 'picture_now']

export interface FillPictureSwitch {
  /** The columns about pictures are there too: `picture_now`, `picture` and `alt.*`. */
  readonly pictures: boolean
}

export const JSON_FORMAT = 'restro-fill'
export const JSON_VERSION = 1

/** The start of a cell a spreadsheet would run, behind any number of `'` marks. */
export const FORMULA = /^'*[=+\-@\t\r]/

/** A JSON list as it is read back; `guide` and `languages` are there for whoever fills it in. */
export const JsonList = z.object({
  format: z.literal(JSON_FORMAT),
  version: z.literal(JSON_VERSION),
  items: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
})

/** `restro-menu-{venue}-{date}.csv` or `.json`; `day` is the venue's own day, `YYYY-MM-DD`. */
export function fillFileName(venueSlug: string, day: string, format: 'csv' | 'json'): string {
  return `restro-menu-${venueSlug.replace(/[^A-Za-z0-9_-]/g, '-')}-${day}.${format}`
}
