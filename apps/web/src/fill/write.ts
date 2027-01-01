// The list of a menu as the two files Restro writes (D208; spec "The file"). Runs in the browser.
import { type FillListName, fillColumns, fillKindOf } from '@restro/core'

import { pickLocalized } from '@/fields/localized'

import { type FillColumn, FORMULA, JSON_FORMAT, JSON_VERSION } from './file'
import { printOptions } from './options'
import type { FillKey, FillList, FillListItem, FillListSection } from './rows'

/** The words of a written list, in the admin's language. */
export interface FillWords {
  /** Each column of the items' readable label; CSV only, followed there by the column's key. */
  readonly headings: Readonly<Partial<Record<FillColumn, string>>>
  /** The section cell of an item that is in none. */
  readonly unsorted: string
  readonly yes: string
  readonly no: string
  /** What a column only staff see is marked with, after its key. */
  readonly staffOnly: string
  /** JSON only: how to fill the list and what not to change. */
  readonly guide: string
}

/**
 * The columns of a written list: those of the kinds, "Has a picture" before the picture, and the
 * options of the POS before their names. Those of the venue's own attributes come last.
 */
export function writtenColumns(
  { languages, attributes }: FillList,
  list: FillListName,
): FillColumn[] {
  const columns = fillColumns(
    list,
    languages,
    attributes.map(({ key }) => key),
  )
  const firstOptions = columns.find((column) => fillKindOf(column)?.kind.key === 'options')
  return columns.flatMap((column): FillColumn[] => {
    if (column === 'picture') return ['picture_now', column]
    return column === firstOptions ? ['options_now', column] : [column]
  })
}

/** What a cell of a written list of items holds. */
export function textOf(item: FillListItem, column: FillColumn, words: FillWords): string {
  if (column === 'picture_now') return item.picture_now ? words.yes : words.no
  if (column === 'options_now')
    return printOptions((item.option_list ?? []).map(({ name }) => name))
  if (column === 'section') return item.section ?? words.unsorted
  // The POS's own name, which only finds the item; ours has columns of its own.
  if (column === 'name') return item.pos_name ?? item.name ?? ''
  return item[column] ?? ''
}

/** What follows the key of a column: of an attribute only staff see, the words that say so. */
export function staffMark({ attributes }: FillList, words: string): (column: string) => string {
  const staff = new Set<string>(
    attributes.filter(({ guestsSee }) => !guestsSee).map(({ key }) => key),
  )
  return (column) => (staff.has(column.split('.')[0] ?? '') ? ` · ${words}` : '')
}

/**
 * UTF-8 with a byte order mark, `;` between cells (Excel on a Bulgarian computer splits there),
 * CRLF line ends. A cell Excel would run as a formula gets one more `'`; `./columns` takes it off.
 */
export function writeFillCsv(list: FillList, words: FillWords): Uint8Array<ArrayBuffer> {
  const columns = writtenColumns(list, 'items')
  const cell = (text: string) => {
    const safe = FORMULA.test(text) ? `'${text}` : text
    return /[";,\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
  }
  const mark = staffMark(list, words.staffOnly)
  const lines = [
    columns.map((column) => `${words.headings[column] ?? ''} [${column}]${mark(column)}`),
    ...list.items.map((item) => columns.map((column) => textOf(item, column, words))),
  ]
  const text = lines.map((line) => line.map(cell).join(';')).join('\r\n')
  return new TextEncoder().encode(`\uFEFF${text}\r\n`)
}

/** Every item and every section with every column, an empty one as `""`, so there is a place to fill it in. */
export function writeFillJson(list: FillList, words: FillWords): Uint8Array<ArrayBuffer> {
  const columns = writtenColumns(list, 'items')
  const sectionColumns = writtenColumns(list, 'sections') as FillKey[]
  const mark = staffMark(list, words.staffOnly)
  const staffOnly = list.attributes.filter(({ guestsSee }) => !guestsSee).map(({ key }) => key)
  const file = {
    format: JSON_FORMAT,
    version: JSON_VERSION,
    guide: words.guide,
    languages: list.languages,
    attributes: Object.fromEntries(
      list.attributes.map(({ key, label }) => [
        key,
        `${pickLocalized(label, list.languages[0] ?? 'bg_BG') ?? ''}${mark(key)}`,
      ]),
    ),
    ...(staffOnly.length > 0 ? { staff_only: staffOnly } : {}),
    items: list.items.map((item) =>
      Object.fromEntries(columns.map((column) => [column, textOf(item, column, words)])),
    ),
    sections: list.sections.map((section: FillListSection) =>
      Object.fromEntries(sectionColumns.map((column) => [column, section[column] ?? ''])),
    ),
  }
  return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`)
}
