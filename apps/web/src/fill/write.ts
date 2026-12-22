// The list of a menu as the two files Restro writes (D208; spec "The file"). Runs in the browser.
import { type FillColumn, FORMULA, JSON_FORMAT, JSON_VERSION } from './file'
import type { FillList, FillListItem } from './rows'

/** The words of a written list, in the admin's language. */
export interface FillWords {
  /** Each column's readable label; CSV only, followed there by the column's key. */
  readonly headings: Readonly<Record<FillColumn, string>>
  /** The section cell of an item that is in none. */
  readonly unsorted: string
  readonly yes: string
  readonly no: string
  /** JSON only: how to fill the list and what not to change. */
  readonly guide: string
}

export interface FillWriteOptions {
  /** Write the columns about pictures too: `picture_now`, `picture` and `alt.*`. */
  readonly pictures: boolean
}

function columnsOf({ languages }: FillList, { pictures }: FillWriteOptions): FillColumn[] {
  return [
    'code',
    'section',
    'name',
    'price',
    ...languages.map((locale) => `description.${locale}` as const),
    'portion',
    ...(pictures
      ? ([
          'picture_now',
          'picture',
          ...languages.map((locale) => `alt.${locale}` as const),
        ] as const)
      : []),
  ]
}

function textOf(item: FillListItem, column: FillColumn, words: FillWords): string {
  if (column === 'picture_now') return item.picture_now ? words.yes : words.no
  if (column === 'section') return item.section ?? words.unsorted
  return item[column] ?? ''
}

/**
 * UTF-8 with a byte order mark, `;` between cells (Excel on a Bulgarian computer splits there),
 * CRLF line ends. A cell Excel would run as a formula gets one more `'`; `./columns` takes it off.
 */
export function writeFillCsv(
  list: FillList,
  words: FillWords,
  options: FillWriteOptions,
): Uint8Array<ArrayBuffer> {
  const columns = columnsOf(list, options)
  const cell = (text: string) => {
    const safe = FORMULA.test(text) ? `'${text}` : text
    return /[";,\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
  }
  const lines = [
    columns.map((column) => `${words.headings[column]} [${column}]`),
    ...list.items.map((item) => columns.map((column) => textOf(item, column, words))),
  ]
  const text = lines.map((line) => line.map(cell).join(';')).join('\r\n')
  return new TextEncoder().encode(`\uFEFF${text}\r\n`)
}

/** Every item with every column, an empty one as `""`, so there is a place to fill it in. */
export function writeFillJson(
  list: FillList,
  words: FillWords,
  options: FillWriteOptions,
): Uint8Array<ArrayBuffer> {
  const columns = columnsOf(list, options)
  const file = {
    format: JSON_FORMAT,
    version: JSON_VERSION,
    guide: words.guide,
    languages: list.languages,
    items: list.items.map((item) =>
      Object.fromEntries(columns.map((column) => [column, textOf(item, column, words)])),
    ),
  }
  return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`)
}
