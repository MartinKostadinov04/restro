// One row of the list "Fill in from a file" gives and takes back (D208), as the browser and the
// server share it. The browser turns a CSV or JSON file into these rows; the server accepts only
// them. Runs in the browser too: nothing here may import server code.
import { LOCALES, type Locale } from '@restro/core'
import { z } from 'zod'

/** What one upload may hold. A preview and a Save take rows in batches: an action's body is 1 MB. */
export const FILL_LIMITS = {
  rows: 2000,
  listBytes: 5 * 1024 * 1024,
  pictures: 500,
  /** The most characters of a description, as the item sheet's own save takes. */
  descriptionLength: 5000,
  /** The most characters of an alternative text, as the Media tab takes. */
  altLength: 300,
  previewRows: 100,
  /** The most items one batch of Save writes. */
  saveRows: 25,
} as const

/** The cells that hold a text per language. */
export type FillTextKey<P extends 'description' | 'alt'> = `${P}.${Locale}`

/** Every cell of a row, by its key in the file. */
export type FillKey =
  | 'code'
  | 'section'
  | 'name'
  | 'price'
  | FillTextKey<'description'>
  | 'portion'
  | 'picture'
  | FillTextKey<'alt'>

/** The cells of a row that change an item; the others say which item it is. */
export type FillCell = Exclude<FillKey, 'code' | 'section' | 'name' | 'price'>

/** The keys of a row, in the order of the list's columns. */
export const FILL_KEYS: readonly FillKey[] = [
  'code',
  'section',
  'name',
  'price',
  ...LOCALES.map((locale) => `description.${locale}` as const),
  'portion',
  'picture',
  ...LOCALES.map((locale) => `alt.${locale}` as const),
]

/** A row's filled cells. An empty cell is never here: it changes nothing, like a missing one. */
export type FillRow = { readonly [K in FillKey]?: string }

const Cells = z.strictObject(
  Object.fromEntries(FILL_KEYS.map((key) => [key, z.string().optional()])),
)

/**
 * A row as it comes from the browser, to its filled cells. A text over its limit passes: it is
 * that cell's answer in the preview, and must not refuse the rows sent with it.
 */
export const FillRowSchema = Cells.transform(
  (cells): FillRow =>
    Object.fromEntries(
      Object.entries(cells).filter(([, text]) => text !== undefined && text.trim() !== ''),
    ),
)

/**
 * One item as the list prints it: a row that, given back untouched, changes nothing. No `section`
 * means the item is in none.
 */
export interface FillListItem extends FillRow {
  readonly code: string
  // The rest is for reading only: never a cell of a row given back.
  /** The item shows a picture today. */
  readonly picture_now: boolean
  /** Where that picture is read from, for a signed-in person, for a limited time. */
  readonly picture_url?: string
  /** The item's names in every language: what rows and picture files are matched with. */
  readonly names: readonly string[]
  /** The titles of every section it is in, in every language. */
  readonly sections: readonly string[]
}

/** A picture this organisation has stored, by the SHA-256 of its bytes. */
export interface FillStoredPicture {
  readonly checksum: string
  readonly assetId: string
  /** Its phone sizes are made. */
  readonly ready: boolean
}

/** The list of one menu: every item once, in the menu's order. */
export interface FillList {
  /** Every language on the venue's list, its main one first (D218): the list's text columns. */
  readonly languages: readonly Locale[]
  readonly items: readonly FillListItem[]
}
