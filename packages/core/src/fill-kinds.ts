// The one list of the kinds of information a file may hold in "Fill in from a file" (D208, D220).
// Pure, and safe in the browser. Everything that deals with a column reads it: matching the columns,
// the plan of an upload, the permission check (`apply/needs.ts`, through `isFilled`) and the lists a
// person downloads. A new kind is a new line here, never a second path.
//
// Which permission a kind asks is not repeated here: it follows from the field it fills in, by the
// same table a change made by hand is asked with (`fillKeys` in `apply/needs.ts`). A field that no
// kind fills in is refused, whoever sends it.
//
// A venue's own attributes (#1448) are kinds too, one for each: `attributeKind`. They are not in the
// list, which is the same for every venue: whoever needs them says which the venue has.

import { type AttributeKey, isAttributeKey } from './attributes'
import { LOCALES, type Locale } from './locales'
import type { NodeType } from './node-types'

/** A file's list is about the items of a menu, or about its sections. */
export type FillListName = 'items' | 'sections'

/** One kind of information: a column of a file, or one column for each language. */
export interface FillKind {
  /** Restro's own key of the column; a kind with languages adds the language: `menu_name.bg_BG`. */
  readonly key: string
  readonly lists: readonly FillListName[]
  /** What the fields belong to. */
  readonly of: NodeType
  /** The fields a cell fills in; none = the column only helps to find the row, and is never written. */
  readonly fields: readonly string[]
  readonly languages: boolean
  /**
   * How a cell is read: a name on one line, a text, a number, a portion, a picture's file name, a list
   * of allergens, one of dietary labels and tags together, the names of an item's options, or a text
   * on one line under one of the venue's attributes.
   */
  readonly cell:
    | 'line'
    | 'text'
    | 'number'
    | 'portion'
    | 'picture'
    | 'allergens'
    | 'labels'
    | 'options'
    | 'attribute'
  /**
   * The words of a person's own heading, in small letters and without the language. One word may
   * stand in two kinds: a heading that names a language means the one with languages.
   */
  readonly words: { readonly bg: readonly string[]; readonly en: readonly string[] }
}

const ITEM_WORDS = {
  bg: ['име', 'наименование', 'артикул', 'напитка'],
  en: ['name', 'item', 'drink'],
} as const
const SECTION_WORDS = {
  bg: ['секция', 'категория', 'име на секция', 'име на секцията', 'име на категория'],
  en: ['section', 'category', 'section name', 'category name'],
} as const

/**
 * In the order of a list's columns. "Labels and tags" is one column for two fields, each with its own
 * permission: whoever holds one of them may use the column, for that field alone (D220).
 */
export const FILL_KINDS = [
  {
    key: 'code',
    lists: ['items', 'sections'],
    of: 'item',
    fields: [],
    languages: false,
    cell: 'line',
    // A person's own "code" is not ours.
    words: { bg: [], en: [] },
  },
  {
    key: 'section',
    lists: ['items', 'sections'],
    of: 'section',
    fields: [],
    languages: false,
    cell: 'line',
    words: SECTION_WORDS,
  },
  {
    key: 'name',
    lists: ['items'],
    of: 'item',
    fields: [],
    languages: false,
    cell: 'line',
    words: ITEM_WORDS,
  },
  {
    key: 'price',
    lists: ['items'],
    of: 'item',
    fields: [],
    languages: false,
    cell: 'line',
    words: { bg: ['цена'], en: ['price'] },
  },
  {
    key: 'menu_name',
    lists: ['items'],
    of: 'item',
    fields: ['name'],
    languages: true,
    cell: 'line',
    words: {
      bg: [...ITEM_WORDS.bg, 'име в менюто'],
      en: [...ITEM_WORDS.en, 'name on the menu', 'menu name'],
    },
  },
  {
    key: 'abv',
    lists: ['items'],
    of: 'item',
    fields: ['abv'],
    languages: false,
    cell: 'number',
    words: {
      bg: ['алкохол', 'алкохолно съдържание', 'алкохолен градус', 'градус', 'градуси'],
      en: ['alcohol', 'alcohol by volume', 'abv', 'alc', 'alc vol'],
    },
  },
  {
    key: 'description',
    lists: ['items'],
    of: 'item',
    fields: ['description'],
    languages: true,
    cell: 'text',
    words: { bg: ['описание'], en: ['description'] },
  },
  {
    key: 'portion',
    lists: ['items'],
    of: 'item',
    fields: ['portion'],
    languages: false,
    cell: 'portion',
    words: { bg: ['порция', 'количество', 'колич'], en: ['portion', 'quantity'] },
  },
  {
    // One cell for the options of the item, in the order of the POS; each name is the option's own.
    key: 'options',
    lists: ['items'],
    of: 'option',
    fields: ['name'],
    languages: true,
    cell: 'options',
    words: {
      bg: ['опции', 'опция', 'имена на опции', 'варианти'],
      en: ['options', 'option', 'option names', 'variants'],
    },
  },
  {
    key: 'allergens',
    lists: ['items'],
    of: 'item',
    fields: ['allergens'],
    languages: false,
    cell: 'allergens',
    words: {
      bg: ['алергени', 'алерген', 'съдържа алергени'],
      en: ['allergens', 'allergen', 'allergies', 'contains allergens'],
    },
  },
  {
    key: 'labels',
    lists: ['items'],
    of: 'item',
    fields: ['dietary', 'tags'],
    languages: false,
    cell: 'labels',
    words: {
      bg: ['диети и тагове', 'диети', 'диета', 'тагове', 'таг', 'етикети', 'етикет'],
      en: [
        'labels and tags',
        'labels',
        'label',
        'tags',
        'tag',
        'diet',
        'dietary',
        'dietary labels',
      ],
    },
  },
  {
    key: 'picture',
    lists: ['items'],
    of: 'item',
    fields: ['image'],
    languages: false,
    cell: 'picture',
    words: { bg: ['снимка'], en: ['picture', 'photo'] },
  },
  {
    key: 'alt',
    lists: ['items'],
    of: 'item',
    fields: ['image'],
    languages: true,
    cell: 'text',
    words: { bg: ['алтернативен текст'], en: ['alt text', 'alternative text'] },
  },
  {
    key: 'section_name',
    lists: ['sections'],
    of: 'section',
    fields: ['title'],
    languages: true,
    cell: 'line',
    words: SECTION_WORDS,
  },
] as const satisfies readonly FillKind[]

type Kind = (typeof FILL_KINDS)[number]
type ColumnOf<K extends Kind> = K extends { languages: true } ? `${K['key']}.${Locale}` : K['key']

/** The kinds every venue has. */
export type FillKindKey = Kind['key']
/** The column of one of the venue's attributes, in one language. */
export type FillAttributeColumn = `${AttributeKey}.${Locale}`
/** Every column a file may have, by Restro's own key. */
export type FillColumnKey = ColumnOf<Kind> | FillAttributeColumn
/** The columns that only help to find what a row is about. */
export type FillFinderKey = ColumnOf<Extract<Kind, { fields: readonly [] }>>
/** The kinds that have a text for each language. */
export type FillTextKind = Extract<Kind, { languages: true }>['key']

/** The kind one of the venue's attributes is: a text for each language, on an item (#1448). */
export function attributeKind(key: AttributeKey): FillKind & { readonly key: AttributeKey } {
  return {
    key,
    lists: ['items'],
    of: 'item',
    fields: [key],
    languages: true,
    cell: 'attribute',
    // A heading names it by the names the venue gave it, which only the venue's list has.
    words: { bg: [], en: [] },
  }
}

/** The column of an attribute in a language. */
export const attributeColumn = (key: AttributeKey, locale: Locale): FillAttributeColumn =>
  `${key}.${locale}`

/**
 * The columns of a list, in its order, with one for each of `languages` where a kind has them; those
 * of the venue's `attributes` come last.
 */
export function fillColumns(
  list: FillListName,
  languages: readonly Locale[] = LOCALES,
  attributes: readonly AttributeKey[] = [],
): FillColumnKey[] {
  const own = list === 'items' ? attributes : []
  return [
    ...FILL_KINDS.filter((kind: FillKind) => kind.lists.includes(list)).flatMap((kind) =>
      kind.languages ? languages.map((locale) => `${kind.key}.${locale}` as const) : [kind.key],
    ),
    ...own.flatMap((key) => languages.map((locale) => attributeColumn(key, locale))),
  ]
}

/**
 * The kind of a column, and its language when the kind has them; undefined = no column of ours. An
 * attribute's column is one whoever's the attribute is: which venue has it, only its list says.
 */
export function fillKindOf(column: string):
  | {
      readonly kind: FillKind & { readonly key: FillKindKey | AttributeKey }
      readonly locale?: Locale
    }
  | undefined {
  const [key, language, ...rest] = column.split('.')
  const kind = isAttributeKey(key) ? attributeKind(key) : FILL_KINDS.find((one) => one.key === key)
  if (kind === undefined || rest.length > 0) return undefined
  if (!kind.languages) return language === undefined ? { kind } : undefined
  const locale = LOCALES.find((one) => one === language)
  return locale === undefined ? undefined : { kind, locale }
}

/** True for a column that changes something, false for one that only finds its row. */
export function fillsIn(column: string): boolean {
  return (fillKindOf(column)?.kind.fields.length ?? 0) > 0
}

/** True for a field some kind fills in: no other is ever written from a file. */
export function isFilled(nodeType: NodeType, fieldKey: string): boolean {
  if (isAttributeKey(fieldKey)) return nodeType === 'item'
  return FILL_KINDS.some((kind: FillKind) => kind.of === nodeType && kind.fields.includes(fieldKey))
}

/** The fields a file fills in on a kind of node, each once, in the order of the columns. */
export function filledFields(
  nodeType: NodeType,
  attributes: readonly AttributeKey[] = [],
): string[] {
  return [
    ...new Set(
      FILL_KINDS.filter((kind) => kind.of === nodeType).flatMap(
        (kind): readonly string[] => kind.fields,
      ),
    ),
    ...(nodeType === 'item' ? attributes : []),
  ]
}
