// One row of the list "Fill in from a file" gives and takes back (D208), as the browser and the
// server share it. The browser turns a CSV or JSON file into these rows; the server accepts only
// them. Runs in the browser too: nothing here may import server code.
import {
  ALLERGENS,
  type Allergen,
  type Attribute,
  type AttributeKey,
  AttributeKeySchema,
  type FillColumnKey,
  type FillFinderKey,
  type FillTextKind,
  fillColumns,
  fillKindOf,
  idSchema,
  isAttributeKey,
  LOCALES,
  type Locale,
  LocaleSchema,
  MAX_ATTRIBUTE_NAME_LENGTH,
} from '@restro/core'
import { z } from 'zod'

/** What one upload may hold, the rows of both its lists together. A preview and a Save take rows in batches: an action's body is 1 MB. */
export const FILL_LIMITS = {
  rows: 2000,
  /**
   * The most columns of a list beside those of the venue's own attributes: Restro's others, in every
   * language, are little more than half of them. `fill.tooManyColumns` says the number.
   */
  columns: 100,
  listBytes: 5 * 1024 * 1024,
  pictures: 500,
  /** The most characters of a name, as renaming by hand takes. */
  nameLength: 120,
  /** The most characters of a description, as the item sheet's own save takes. */
  descriptionLength: 5000,
  /** The most characters of an alternative text, as the Media tab takes. */
  altLength: 300,
  /** The most characters of a cell of allergens, or of labels and tags. */
  wordsLength: 2000,
  /** The most characters of a cell with the names of an item's options. */
  optionsLength: 5000,
  /** The most options of one item a person's answer is about. */
  options: 500,
  /** The most tags one file adds to the venue's. `fill.tooManyNewTags` says the number. */
  newTags: 100,
  previewRows: 100,
  /** The most items one batch of Save writes. */
  saveRows: 25,
} as const

/** The cells that hold a text per language. */
export type FillTextKey<P extends FillTextKind> = `${P}.${Locale}`

/** Every cell of a row, by its key in the file: the columns of core's one list of kinds. */
export type FillKey = FillColumnKey

/** The cells of a row that change something; the others say what the row is about. */
export type FillCell = Exclude<FillKey, FillFinderKey>

/**
 * The keys every row may have, about an item or a section, each once, in the order of the lists'
 * columns. A row about an item may also name the venue's own attributes: `isFillKey`.
 */
export const FILL_KEYS: readonly FillKey[] = [
  ...new Set([...fillColumns('items'), ...fillColumns('sections')]),
]

const KEYS: ReadonlySet<string> = new Set(FILL_KEYS)

/** Whether a key is one of a row: which attributes a venue has, only its list says. */
export const isFillKey = (key: string): key is FillKey =>
  KEYS.has(key) || isAttributeKey(fillKindOf(key)?.kind.key)

/** The attributes a row's cells are about. */
export const attributesIn = (cells: FillRow): AttributeKey[] => [
  ...new Set(
    Object.keys(cells).flatMap((key) => {
      const named = fillKindOf(key)?.kind.key
      return isAttributeKey(named) ? [named] : []
    }),
  ),
]

/** A row's filled cells. An empty cell is never here: it changes nothing, like a missing one. */
export type FillRow = { readonly [K in FillKey]?: string }

const Cells = z
  .record(z.string(), z.string().optional())
  .refine((cells) => Object.keys(cells).every(isFillKey))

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

/** What a person said words of a cell of allergens mean; no allergens = the words are left out. */
export interface FillSettled {
  readonly words: string
  readonly allergens: readonly Allergen[]
}

/** The answers that go with a row: one for each word of its allergens Restro doesn't know. */
export const FillSettledSchema = z
  .array(
    z.strictObject({
      words: z.string().max(FILL_LIMITS.wordsLength + 1),
      allergens: z.array(z.enum(ALLERGENS)).max(ALLERGENS.length),
    }),
  )
  .max(FILL_LIMITS.wordsLength)

/**
 * What a person said the names of a cell of options belong to, where there are more or fewer than
 * the item has options, or the file was made with other options: every option of it, with the place of its name among those of the cell.
 */
export type FillMatched = readonly {
  readonly language: Locale
  readonly options: readonly { readonly id: string; readonly name: number | null }[]
}[]

/** The answer that goes with a row; 'leave' = the item's options stay as they are. */
export const FillMatchedSchema = z.union([
  z.literal('leave'),
  z
    .array(
      z.strictObject({
        language: z.enum(LOCALES),
        options: z
          .array(
            z.strictObject({
              id: idSchema('nd'),
              name: z.int().min(0).max(FILL_LIMITS.optionsLength).nullable(),
            }),
          )
          .max(FILL_LIMITS.options),
      }),
    )
    .max(LOCALES.length),
])

/** What `options_now` of a row said; one over the limit is cut, and says other options then. */
export const FillOptionsNowSchema = z.string().max(FILL_LIMITS.optionsLength + 1)

/** One of the venue's own attributes (#1448), or one an upload would make. */
export type FillAttribute = Pick<Attribute, 'key' | 'label' | 'guestsSee'>

/**
 * The attributes an upload asks for that the venue doesn't have. Each goes by a key the browser made
 * up: the real one is made with the attribute, when the upload is saved.
 */
export const NewAttributesSchema = z
  .array(
    z.strictObject({
      key: AttributeKeySchema,
      label: z.partialRecord(LocaleSchema, z.string().trim().min(1).max(MAX_ATTRIBUTE_NAME_LENGTH)),
      guestsSee: z.boolean(),
    }),
  )
  .max(FILL_LIMITS.columns)

/** A tag of the venue, with its names in every language. */
export interface FillTag {
  readonly id: string
  /** What the Studio calls it: its name in the venue's main language, else one it has. */
  readonly name: string
  readonly names: readonly string[]
  readonly archived: boolean
}

/** An option of an item, as the POS has it: what a name in a file is matched with. */
export interface FillListOption {
  readonly id: string
  /** What the POS calls it, else what it is called; undefined = nothing. */
  readonly name?: string
  readonly groupId: string
  /** The heading of its group. */
  readonly group?: string
}

/**
 * One item as the list prints it: a row that, given back untouched, changes nothing. No `section`
 * means the item is in none.
 */
export interface FillListItem extends FillRow {
  readonly code: string
  // The rest is for reading only: never a cell of a row given back.
  /** The name the POS gave it, which the list prints as its `name`: what it shows may be ours. */
  readonly pos_name?: string
  /** The item shows a picture today. */
  readonly picture_now: boolean
  /** Its options, group by group in the POS's order; undefined = it has none. */
  readonly option_list?: readonly FillListOption[]
  /** Where that picture is read from, for a signed-in person, for a limited time. */
  readonly picture_url?: string
  /** The item's names in every language: what rows and picture files are matched with. */
  readonly names: readonly string[]
  /** The titles of every section it is in, in every language. */
  readonly sections: readonly string[]
}

/** One section as the list prints it, with what it has of ours; `section` is what it is called. */
export interface FillListSection extends FillRow {
  readonly code: string
  // The rest is for reading only, as an item's.
  /** What the section it is in is called; undefined = in none. */
  readonly inside?: string
  /** Its names in every language, the POS's included: what rows are matched with. */
  readonly names: readonly string[]
}

/** A picture this organisation has stored, by the SHA-256 of its bytes. */
export interface FillStoredPicture {
  readonly checksum: string
  readonly assetId: string
  /** Its phone sizes are made. */
  readonly ready: boolean
}

/** The list of one menu: every item and every section once, in the menu's order. */
export interface FillList {
  /** Every language on the venue's list, its main one first (D218): the list's text columns. */
  readonly languages: readonly Locale[]
  readonly items: readonly FillListItem[]
  readonly sections: readonly FillListSection[]
  /** The venue's tags, the archived ones too: what the words of a file are compared with. */
  readonly tags: readonly FillTag[]
  /** Its own attributes, those only staff see too, in its order. */
  readonly attributes: readonly FillAttribute[]
}
