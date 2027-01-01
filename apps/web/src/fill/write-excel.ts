// The list of a menu as a filled-in workbook (D220). Runs in the browser. The only file that imports
// the library, and the page loads it only when somebody downloads.
import writeXlsxFile, { type CellObject } from 'write-excel-file/universal'

import { type FillColumn, FORMULA } from './file'
import type { FillList } from './rows'
import { type FillWords, staffMark, textOf, writtenColumns } from './write'
import { xmlText } from './xml-text'

export interface ExcelWords extends Omit<FillWords, 'headings' | 'guide'> {
  /** The readable label of each column of both lists, followed there by the column's key. */
  readonly headings: Readonly<Partial<Record<FillColumn, string>>>
  readonly sheets: { readonly items: string; readonly sections: string; readonly help: string }
  /** The lines of the third sheet. */
  readonly help: readonly string[]
}

/** The columns that only find the item: grey, and nothing typed there changes the menu. */
const FINDS: ReadonlySet<FillColumn> = new Set([
  'code',
  'section',
  'name',
  'price',
  'options_now',
  'picture_now',
])

/** The most one cell of Excel holds. A longer text is left out: an empty cell changes nothing. */
const MOST = 32767

const GREY = '#E7E6E6'

/** What XML holds but the library would drop: written as the code of itself, as Excel writes it. */
const DROPPED = /[\x7F-\x84\x86-\x9F\uFFFD\p{Noncharacter_Code_Point}]/gu

const asCode = (character: string) =>
  character
    .split('')
    .map((unit) => `_x${unit.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`)
    .join('')

/** Text stays text: "@" keeps Excel from reading "007" or "1/2" as anything else, typed over too. */
function textCell(text: string, style: Partial<CellObject> = {}): CellObject {
  const held = xmlText(text)
  return {
    // "_x0041_" in a workbook means "A": its first "_" is written as the code of itself.
    value:
      held.length > MOST
        ? ''
        : held.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_').replace(DROPPED, asCode),
    type: String,
    format: '@',
    wrap: true,
    alignVertical: 'top',
    ...style,
  }
}

function cell(column: FillColumn, value: string): CellObject {
  // A cell that begins like a formula gets one more "'", as in the CSV; the upload takes it off.
  const held = xmlText(value)
  const text = FORMULA.test(held) ? `'${held}` : held
  const style = FINDS.has(column) ? { backgroundColor: GREY } : {}
  // The alcohol % is a number, shown with the decimal mark of the person's computer.
  if (column === 'abv' && /^\d+([.,]\d+)?$/.test(text)) {
    return { value: Number(text.replace(',', '.')), type: Number, alignVertical: 'top' }
  }
  return textCell(text, style)
}

function width(column: FillColumn): number {
  if (column.startsWith('description.') || column.startsWith('alt.')) return 48
  return column === 'code' ? 16 : 24
}

function sheet(
  name: string,
  columns: readonly FillColumn[],
  rows: readonly (readonly string[])[],
  words: ExcelWords,
  mark: (column: FillColumn) => string,
) {
  const heading = (column: FillColumn) =>
    textCell(`${words.headings[column] ?? ''} [${column}]${mark(column)}`, {
      fontWeight: 'bold',
      ...(FINDS.has(column) ? { backgroundColor: GREY } : {}),
    })
  return {
    sheet: name,
    stickyRowsCount: 1,
    columns: columns.map((column) => ({ width: width(column) })),
    data: [
      columns.map(heading),
      ...rows.map((row) => columns.map((column, at) => cell(column, row[at] ?? ''))),
    ],
  }
}

export async function writeFillExcel(list: FillList, words: ExcelWords): Promise<Blob> {
  const items = writtenColumns(list, 'items')
  const sections = writtenColumns(list, 'sections')
  const itemWords = { ...words, guide: '' }
  const mark = staffMark(list, words.staffOnly)
  return writeXlsxFile([
    sheet(
      words.sheets.items,
      items,
      list.items.map((item) => items.map((column) => textOf(item, column, itemWords))),
      words,
      mark,
    ),
    sheet(
      words.sheets.sections,
      sections,
      list.sections.map((section) =>
        sections.map((column) => (section as Partial<Record<FillColumn, string>>)[column] ?? ''),
      ),
      words,
      mark,
    ),
    {
      sheet: words.sheets.help,
      columns: [{ width: 100 }],
      data: words.help.map((line) => [textCell(line)]),
    },
  ]).toBlob()
}
