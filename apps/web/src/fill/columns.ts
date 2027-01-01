// What each column of a given list means, and the rows it then holds (D208; spec "Step 2"). Runs
// in the browser. In this order: Restro's own key, the words of the heading and the names of the
// venue's attributes, a guess from the cells, else the column is not used. The keys and the words are
// core's one list of kinds.
import {
  attributeColumn,
  decimalToMinor,
  FILL_KINDS,
  type FillKind,
  type FillListName,
  fillColumns,
  fillKindOf,
  fillsIn,
  findAttributeByName,
  isAttributeKey,
  isPriceText,
  LOCALES,
  type Locale,
  namesPrice,
} from '@restro/core'

import { parsePortion } from '@/server/fill/portion'

import { type FillTable, FORMULA, ourColumn } from './file'
import { type FillCandidate, fold } from './match'
import { type FillAttribute, type FillKey, type FillRow, FillRowSchema } from './rows'

/** A column's suggested meaning; null = not used; `ask` = it waits for the person's choice. */
export type FillColumnSuggestion = FillKey | null | 'ask'

/** How a person may write a language in a heading. */
const LANGUAGE_WORDS: ReadonlyMap<string, Locale> = new Map(
  Object.entries({
    bg_BG: ['bg', 'български', 'bulgarian'],
    en_US: ['en', 'английски', 'english'],
    de_DE: ['de', 'немски', 'german'],
    es_ES: ['es', 'испански', 'spanish'],
    fr_FR: ['fr', 'френски', 'french'],
    it_IT: ['it', 'италиански', 'italian'],
    ro_RO: ['ro', 'румънски', 'romanian'],
    ru_RU: ['ru', 'руски', 'russian'],
    sr_RS: ['sr', 'сръбски', 'serbian'],
    el_GR: ['el', 'gr', 'гръцки', 'greek'],
    tr_TR: ['tr', 'турски', 'turkish'],
  } satisfies Record<Locale, readonly string[]>).flatMap(([locale, words]) =>
    words.map((word) => [word, locale as Locale] as const),
  ),
)

/** The key in square brackets a heading of a list Restro wrote ends with. */
function bracketed(heading: string): string | undefined {
  return /\[([^\]]+)\]\s*$/.exec(heading)?.[1]
}

const LANGUAGE = `(?:${[...LANGUAGE_WORDS.keys()].join('|')})`
/** A language after the name of a column: "Region (EN)", „Регион, на английски“. */
const LANGUAGE_AFTER = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:in|на)\\s+)?${LANGUAGE}[\\p{P}\\s]*$`,
  'iu',
)
/** And before it: "EN: Region". */
const LANGUAGE_BEFORE = new RegExp(`^[\\p{P}\\s]*${LANGUAGE}(?![\\p{L}\\p{N}])`, 'iu')
const EDGES = /^[\s,;:/|_([–—-]+|[\s,;:/|_([–—-]+$/gu

/** A heading without the key Restro wrote after it. */
const withoutKey = (heading: string): string => {
  const key = bracketed(heading)
  const own = key !== undefined && ourColumn(key) !== undefined
  const text = own ? heading.slice(0, heading.lastIndexOf('[')) : heading
  return text.normalize('NFC').replace(/\s+/g, ' ').trim()
}

/**
 * What a heading calls its column, without the language it names; the whole heading when it names
 * nothing else.
 */
export function nameInHeading(heading: string): string {
  const text = withoutKey(heading)
  const after = text.replace(LANGUAGE_AFTER, '')
  const name = (after === text ? text.replace(LANGUAGE_BEFORE, '') : after).replace(EDGES, '')
  return name || text
}

/** The heading of a column as a person reads it: of a JSON list, with the name of an attribute. */
export function headingAt({ headings, named }: FillTable, at: number): string {
  const heading = headings[at] ?? ''
  const { kind, locale } = fillKindOf(ourColumn(heading) ?? '') ?? {}
  const name = isAttributeKey(kind?.key) ? named?.[kind.key]?.trim() : undefined
  return name ? `${name}, ${(locale ?? '').slice(0, 2).toUpperCase()}` : heading
}

type Heading =
  | { readonly column: string }
  /** The kinds its words may mean, and the language it names. None = it is not recognised. */
  | { readonly kinds: readonly FillKind[]; readonly language: Locale | undefined }

function readHeading(heading: string): Heading {
  const text = heading.normalize('NFC').trim()
  const column = ourColumn(bracketed(text) ?? text)
  if (column !== undefined) return { column }
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const rest = words.filter(
    (word, at) =>
      !LANGUAGE_WORDS.has(word) &&
      !/^\d+$/.test(word) &&
      // "in English", „на английски“
      !((word === 'in' || word === 'на') && LANGUAGE_WORDS.has(words[at + 1] ?? '')),
  )
  const meant = rest.join(' ')
  return {
    kinds: FILL_KINDS.filter(({ words: { bg, en } }: FillKind) => [...bg, ...en].includes(meant)),
    language: words.map((word) => LANGUAGE_WORDS.get(word)).find(Boolean),
  }
}

/** The language a heading names. */
export function languageIn(heading: string): Locale | undefined {
  const own = fillKindOf(ourColumn(bracketed(heading) ?? '') ?? '')?.locale
  const read = readHeading(withoutKey(heading))
  return own ?? ('kinds' in read ? read.language : undefined)
}

/**
 * The attribute of the venue a heading names, in any of its languages, and the language of the
 * column: the one the heading names, else the one it is called that in.
 */
function attributeIn(
  heading: string,
  attributes: readonly FillAttribute[],
  languages: readonly Locale[],
): FillKey | undefined {
  for (const name of [withoutKey(heading), nameInHeading(heading)]) {
    const found = findAttributeByName(attributes, name)
    if (found === undefined) continue
    const called = languages.find(
      (locale) =>
        found.label[locale] !== undefined &&
        findAttributeByName([{ label: { [locale]: found.label[locale] } }], name) !== undefined,
    )
    const language = languageIn(heading) ?? called ?? languages[0]
    return language && attributeColumn(found.key, language)
  }
  return undefined
}

/** The kinds a new attribute is never made of: what finds an item, and its price (D220). */
const GREY: ReadonlySet<string> = new Set(['code', 'name', 'price'])

const wordsOf = (...words: readonly string[]): ReadonlySet<string> => new Set(words)
/** A word that makes a heading one of a code, which guests have no use for, wherever it stands. */
const CODE_WORDS = wordsOf(
  ...['код', 'кода', 'кодът', 'кодове', 'баркод', 'скю', 'kod', 'barkod'],
  ...['code', 'codes', 'barcode', 'sku', 'plu', 'ean', 'gtin', 'id'],
)
const POS_WORDS = wordsOf('каса', 'касата', 'касов', 'касово', 'пос', 'pos', 'till')
const NAME_WORDS = wordsOf('име', 'името', 'наименование', 'название', 'артикул', 'name', 'item')
/** What says that a number is a code: "Артикулен номер", "Item no." */
const ITEM_WORDS = wordsOf('артикулен', 'артикул', 'каталожен', 'item', 'article', 'product')
const NUMBER_WORDS = wordsOf('номер', '№', 'no', 'nr', 'number')

/** Whether a heading says that its column is a code, or what the POS calls the item. */
function namesCodeOrPosName(heading: string): boolean {
  const words =
    withoutKey(heading)
      .toLowerCase()
      .match(/[\p{L}\p{M}]+|№/gu) ?? []
  const some = (known: ReadonlySet<string>) => words.some((word) => known.has(word))
  return (
    some(CODE_WORDS) ||
    (some(POS_WORDS) && some(NAME_WORDS)) ||
    (some(ITEM_WORDS) && some(NUMBER_WORDS))
  )
}

/** The kinds the words of a heading may mean, whatever key stands after them. */
const kindsSaid = (heading: string): readonly string[] => {
  const read = readHeading(withoutKey(heading))
  return 'kinds' in read ? read.kinds.map(({ key }) => key) : [read.column]
}

/** Whether a heading says nothing Restro knows, so its cells may. */
export const isUnknown = (heading: string): boolean => kindsSaid(heading).length === 0

/** A number with nothing beside it, in hundredths; `whole`: it has no fraction. */
function numberIn(text: string): { readonly amount: number; readonly whole: boolean } | null {
  const [, digits = '', fraction] =
    /^(\d{1,3}(?:[\s.,'’]\d{3})+|\d{1,12})(?:[.,](\d{1,2}))?$/u.exec(text.trim()) ?? []
  if (digits === '') return null
  const decimal = `${digits.replace(/\D/g, '')}.${fraction ?? '0'}`
  return { amount: decimalToMinor(decimal), whole: fraction === undefined }
}

const half = (count: number, of: number) => count > 0 && count * 2 >= of

/** Whether a column says it holds prices: by its heading, or by half of its cells being money. */
export function holdsPrices(heading: string, cells: readonly string[]): boolean {
  if (namesPrice(withoutKey(heading)) || kindsSaid(heading).includes('price')) return true
  const filled = cells.filter((cell) => cell.trim() !== '')
  return half(filled.filter(isPriceText).length, filled.length)
}

/**
 * Whether half of the cells are the price of the very item their row is about. A few whole numbers
 * may be that by chance, so those count from three on. `priceOf`: what the item of a row costs, as
 * the list prints it.
 */
export function holdsOwnPrices(
  cells: readonly string[],
  priceOf: (row: number) => string | undefined,
): boolean {
  const priced = cells.flatMap((cell, row) => {
    if (cell.trim() === '') return []
    // Of "12,50 €" the number alone.
    const price = numberIn(/\d(?:[\d\s.,]*\d)?/u.exec(priceOf(row) ?? '')?.[0] ?? '')
    return price === null ? [] : [{ is: numberIn(cell), price }]
  })
  const same = priced.filter(({ is, price }) => is?.amount === price.amount)
  return half(same.length, priced.length) && (same.length >= 3 || same.some(({ is }) => !is?.whole))
}

/**
 * What a column offers of attributes: a new one too; only those the venue has; none, because it holds
 * prices; none, because it finds the item.
 */
export type FillColumnOffer = 'new' | 'existing' | 'price' | 'none'

/**
 * Only a column whose heading says nothing Restro knows, and whose cells are no codes and no names of
 * items (`guess`), can be a new one. `prices`: its cells are prices, or its heading says so. A column
 * of Restro's own list says by its key what it is; "Price" alone is a person's word as well.
 */
export function offerOf(
  heading: string,
  guess: FillKey | undefined,
  prices: boolean,
  attributes: readonly FillAttribute[],
): FillColumnOffer {
  const written = readHeading(heading)
  if ('column' in written) {
    const key = fillKindOf(written.column)?.kind.key
    if (key === 'price' && bracketed(heading) === undefined) return 'price'
    if (!isAttributeKey(key)) return GREY.has(key ?? '') ? 'none' : 'existing'
    if (attributes.some((one) => one.key === key)) return 'existing'
  }
  if (prices) return 'price'
  const said = kindsSaid(heading)
  if (said.length > 0) return said.some((key) => GREY.has(key)) ? 'none' : 'existing'
  if (attributeIn(heading, attributes, LOCALES) !== undefined) return 'new'
  return GREY.has(guess ?? '') || namesCodeOrPosName(heading) ? 'none' : 'new'
}

/** Whether a table is about items or about sections, by its headings; undefined = they don't say. */
export function listOf(headings: readonly string[]): FillListName | undefined {
  const kinds = headings.flatMap((heading): readonly FillKind[] => {
    const read = readHeading(heading)
    if ('kinds' in read) return read.kinds
    const kind = fillKindOf(read.column)?.kind
    return kind === undefined ? [] : [kind]
  })
  // A section stands in a list of items too, to tell two of one name apart.
  if (kinds.some((kind) => !kind.lists.includes('sections'))) return 'items'
  return kinds.some((kind) => kind.of === 'section') ? 'sections' : undefined
}

/** What a column without a heading Restro knows may be, by what its cells hold; undefined = no idea. */
export function guessColumn(
  cells: readonly string[],
  list: FillListName,
  candidates: readonly FillCandidate[],
): FillKey | undefined {
  const texts = cells.map((cell) => cell.trim()).filter((cell) => cell !== '')
  if (texts.length === 0) return undefined
  const half = (known: ReadonlySet<string>) =>
    texts.filter((text) => known.has(fold(text))).length * 2 >= texts.length
  const folded = (of: (one: FillCandidate) => readonly (string | undefined)[]) =>
    new Set(candidates.flatMap((one) => of(one).map((text) => fold(text ?? ''))).filter(Boolean))
  if (half(folded((one) => [one.id]))) return 'code'
  if (half(folded((one) => one.names))) return list === 'items' ? 'name' : 'section'
  if (list === 'sections') return undefined
  if (half(folded((one) => one.sections))) return 'section'
  if (half(folded((one) => [one.price]))) return 'price'
  if (texts.every((text) => /\.(jpe?g|png|webp)$/i.test(text))) return 'picture'
  if (texts.every((text) => parsePortion(text) !== null)) return 'portion'
  // One and the same percent in every row is more likely a tax than how strong each drink is.
  const percents = texts.every((text) => /^\d{1,2}([.,]\d+)?\s*%$/.test(text))
  return percents && (texts.length === 1 || new Set(texts).size > 1) ? 'abv' : undefined
}

/**
 * A suggestion per heading, in their order. One field takes one column: a second one waits.
 * `guess`: what the cells of the column at a place look like, asked only when its heading says
 * nothing. A column of prices (`isPrice`) is never one of the venue's `attributes`.
 */
export function suggestColumns(
  headings: readonly string[],
  languages: readonly Locale[],
  list: FillListName = 'items',
  guess: (at: number) => FillKey | undefined = () => undefined,
  attributes: readonly FillAttribute[] = [],
  isPrice: (at: number) => boolean = () => false,
): FillColumnSuggestion[] {
  const offered = fillColumns(
    list,
    languages,
    attributes.map(({ key }) => key),
  )
  const own = new Set<string>(attributes.map(({ key }) => key))
  const suggestions: FillColumnSuggestion[] = headings.map(() => null)
  const taken = new Set<FillKey>()
  const suggest = (at: number, key: string | undefined) => {
    const meaning = offered.find((one) => one === key)
    if (meaning === undefined) return
    suggestions[at] = taken.has(meaning) ? 'ask' : meaning
    taken.add(meaning)
  }

  /** Texts whose heading says no language: they come after those that do. */
  const plain: { at: number; key: string }[] = []
  const unknown: number[] = []
  for (const [at, heading] of headings.entries()) {
    const written = readHeading(heading)
    const key = 'column' in written ? fillKindOf(written.column)?.kind.key : undefined
    // The key of an attribute of another venue says nothing here; its name still may.
    const read = isAttributeKey(key) && !own.has(key) ? readHeading(withoutKey(heading)) : written
    if ('column' in read) {
      suggest(at, read.column)
      continue
    }
    const named =
      list === 'items' && !isPrice(at) && !read.kinds.some((kind) => GREY.has(kind.key))
        ? attributeIn(heading, attributes, languages)
        : undefined
    if (named !== undefined) {
      suggest(at, named)
      continue
    }
    const kinds = read.kinds.filter((kind) => kind.lists.includes(list))
    const kind = kinds.find((one) => one.languages === (read.language !== undefined)) ?? kinds[0]
    if (kind === undefined) unknown.push(at)
    else if (!kind.languages) suggest(at, kind.key)
    else if (read.language === undefined) plain.push({ at, key: kind.key })
    else suggest(at, `${kind.key}.${read.language}`)
  }
  // The venue's main language, when nothing else took it.
  const [main] = languages
  for (const { at, key } of plain) suggest(at, `${key}.${main}`)
  for (const at of unknown) {
    const key = guess(at)
    if (key !== undefined && !taken.has(key)) suggest(at, key)
  }
  return suggestions
}

/** What takes the `'` off a cell that the writer of a list of ours added; any other list keeps it. */
function unmark(headings: readonly string[]): (text: string) => string {
  const ours = headings.some((heading) => ourColumn(bracketed(heading) ?? '') !== undefined)
  const marked = new RegExp(`^'(?=${FORMULA.source.slice(1)})`)
  return (text) => (ours ? text.replace(marked, '') : text)
}

/**
 * Of each row, by its place: the options its item had when the list was made, as the column
 * `options_now` says. Undefined = the list has no such column.
 */
export function optionsNowOf({ headings, rows }: FillTable): (at: number) => string | undefined {
  const column = headings.findIndex((heading) => {
    const read = readHeading(heading)
    return 'column' in read && read.column === 'options_now'
  })
  const plain = unmark(headings)
  return (at) => (column < 0 ? undefined : plain(rows[at]?.[column] ?? ''))
}

/**
 * The rows of the table, with the meanings as they stand (suggested or chosen). A row with nothing
 * to fill in is not given. In a list Restro wrote, the `'` its writer added comes off.
 */
export function rowsOfTable(
  { headings, rows }: FillTable,
  meanings: readonly FillColumnSuggestion[],
): FillRow[] {
  const plain = unmark(headings)
  return rows.flatMap((row) => {
    const cells: Partial<Record<FillKey, string>> = {}
    meanings.forEach((key, at) => {
      if (key === null || key === 'ask') return
      cells[key] = plain(row[at] ?? '')
    })
    const filled = FillRowSchema.parse(cells)
    const fills = Object.keys(filled).some(fillsIn)
    return fills ? [filled] : []
  })
}
