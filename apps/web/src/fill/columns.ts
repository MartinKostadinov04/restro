// What each column of a given list means, and the rows it then holds (D208; spec "Step 2"). Runs
// in the browser.
import type { Locale } from '@restro/core'

import { FILL_COLUMNS, type FillPictureSwitch, FORMULA } from './file'
import type { FillTable } from './read'
import { type FillCell, type FillKey, type FillRow, FillRowSchema } from './rows'

/** A column's suggested meaning; null = not used; `ask` = it waits for the person's choice. */
export type FillColumnSuggestion = FillKey | null | 'ask'

type Meaning = 'name' | 'section' | 'price' | 'description' | 'portion' | 'picture' | 'alt'

/** The words of a person's own headings. */
const WORDS: Readonly<Record<string, Meaning>> = {
  name: 'name',
  item: 'name',
  drink: 'name',
  име: 'name',
  артикул: 'name',
  напитка: 'name',
  category: 'section',
  секция: 'section',
  категория: 'section',
  цена: 'price',
  'alt text': 'alt',
  'alternative text': 'alt',
  'алтернативен текст': 'alt',
  description: 'description',
  описание: 'description',
  portion: 'portion',
  quantity: 'portion',
  порция: 'portion',
  количество: 'portion',
  колич: 'portion',
  picture: 'picture',
  photo: 'picture',
  снимка: 'picture',
}

const LANGUAGE_WORDS: Readonly<Record<string, Locale>> = {
  bg: 'bg_BG',
  български: 'bg_BG',
  bulgarian: 'bg_BG',
  en: 'en_US',
  английски: 'en_US',
  english: 'en_US',
}

/** The meanings a person may choose for a column; `languages` as the list read gives them. */
export function fillColumnKeys(
  languages: readonly Locale[],
  { pictures }: FillPictureSwitch,
): FillKey[] {
  return [
    'code',
    'name',
    'section',
    'price',
    ...languages.map((locale) => `description.${locale}` as const),
    'portion',
    ...(pictures
      ? (['picture', ...languages.map((locale) => `alt.${locale}` as const)] as const)
      : []),
  ]
}

/** The key in square brackets a heading of a list Restro wrote ends with. */
function bracketed(heading: string): string | undefined {
  return /\[([^\]]+)\]\s*$/.exec(heading)?.[1]
}

/** The column of ours a key names, whatever its capital letters. */
const ourColumn = (key: string) =>
  FILL_COLUMNS.find((column) => column.toLowerCase() === key.toLowerCase())

/** A suggestion per heading, in their order. One field takes one column: a second one waits. */
export function suggestColumns(
  headings: readonly string[],
  languages: readonly Locale[],
  options: FillPictureSwitch,
): FillColumnSuggestion[] {
  const offered = fillColumnKeys(languages, options)
  const suggestions: FillColumnSuggestion[] = headings.map(() => null)
  const taken = new Set<FillKey>()
  const suggest = (at: number, key: string | undefined) => {
    const meaning = offered.find((one) => one === key)
    if (meaning === undefined) return
    suggestions[at] = taken.has(meaning) ? 'ask' : meaning
    taken.add(meaning)
  }

  /** Texts whose heading says no language: they come after those that do. */
  const plain: { at: number; text: 'description' | 'alt' }[] = []
  for (const [at, heading] of headings.entries()) {
    const text = heading.normalize('NFC').trim()
    const column = ourColumn(bracketed(text) ?? text)
    if (column !== undefined) {
      suggest(at, column)
      continue
    }
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
    const language = words.map((word) => LANGUAGE_WORDS[word]).find(Boolean)
    const rest = words.filter((word) => !LANGUAGE_WORDS[word] && !/^\d+$/.test(word))
    const meaning = WORDS[rest.join(' ')]
    if (meaning !== 'description' && meaning !== 'alt') suggest(at, meaning)
    else if (language === undefined) plain.push({ at, text: meaning })
    else suggest(at, `${meaning}.${language}`)
  }
  // The venue's main language, when nothing else took it.
  const [main] = languages
  for (const { at, text } of plain) suggest(at, `${text}.${main}`)
  return suggestions
}

const FILLABLE = /^(description\.|alt\.|portion$|picture$)/

/**
 * The rows of the table, with the meanings as they stand (suggested or chosen). A row with nothing
 * to fill in is not given. In a list Restro wrote, the `'` its writer added comes off.
 */
export function rowsOfTable(
  { headings, rows }: FillTable,
  meanings: readonly FillColumnSuggestion[],
): FillRow[] {
  const ours = headings.some((heading) => ourColumn(bracketed(heading) ?? '') !== undefined)
  const marked = new RegExp(`^'(?=${FORMULA.source.slice(1)})`)
  return rows.flatMap((row) => {
    const cells: Partial<Record<FillKey, string>> = {}
    meanings.forEach((key, at) => {
      if (key === null || key === 'ask') return
      const text = row[at] ?? ''
      cells[key] = ours ? text.replace(marked, '') : text
    })
    const filled = FillRowSchema.parse(cells)
    const fills = (Object.keys(filled) as FillCell[]).some((key) => FILLABLE.test(key))
    return fills ? [filled] : []
  })
}
