// What each column of a given list means, and the rows it then holds (D208; spec "Step 2"). Runs
// in the browser. In this order: Restro's own key, the words of the heading, a guess from the cells,
// else the column is not used. The keys and the words are core's one list of kinds.
import {
  FILL_KINDS,
  type FillKind,
  type FillListName,
  fillColumns,
  fillKindOf,
  fillsIn,
  type Locale,
} from '@restro/core'

import { parsePortion } from '@/server/fill/portion'

import { FILL_COLUMNS, type FillTable, FORMULA } from './file'
import { type FillCandidate, fold } from './match'
import { type FillKey, type FillRow, FillRowSchema } from './rows'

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

/** The column of ours a key names, whatever its capital letters. */
const ourColumn = (key: string) =>
  FILL_COLUMNS.find((column) => column.toLowerCase() === key.toLowerCase())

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
 * nothing.
 */
export function suggestColumns(
  headings: readonly string[],
  languages: readonly Locale[],
  list: FillListName = 'items',
  guess: (at: number) => FillKey | undefined = () => undefined,
): FillColumnSuggestion[] {
  const offered = fillColumns(list, languages)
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
    const read = readHeading(heading)
    if ('column' in read) {
      suggest(at, read.column)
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
