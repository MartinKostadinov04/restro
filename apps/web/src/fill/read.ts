// A list as a person gives it back, from its bytes to a table of headings and cells (D208; spec
// "The file"). Runs in the browser. A file is read whole or refused: never a part of its rows.
import type { FillListName } from '@restro/core'
import type { z } from 'zod'

import { listOf } from './columns'
import { type FillTable, isAttributeHeading, JsonList, OWN_KEY, unmarked } from './file'
import { FILL_LIMITS } from './rows'

export type FillRefusal =
  | 'too_big'
  | 'too_many_rows'
  | 'too_many_columns'
  | 'unreadable'
  | 'no_headings'

export type FillRead =
  /** A list of items, of sections, or both: one at least. */
  | { readonly ok: true; readonly items?: FillTable; readonly sections?: FillTable }
  | { readonly ok: false; readonly reason: FillRefusal }

const refused = (reason: FillRefusal): FillRead => ({ ok: false, reason })

/** Async, so that a reader loaded only when its kind of file is chosen fits behind it. */
export async function readFillList(bytes: Uint8Array): Promise<FillRead> {
  if (bytes.length > FILL_LIMITS.listBytes) return refused('too_big')
  if (isZip(bytes)) return readWorkbook(bytes)
  const text = decode(bytes)
  // A NUL is in no text file: an old .xls workbook, a picture, UTF-16 without its mark.
  if (text === null || text.includes('\0')) return refused('unreadable')
  if (text.trimStart().startsWith('{')) return readJson(text)
  const grid = csvGrid(text)
  return grid === null ? refused('unreadable') : listsOf([grid])
}

/** How a ZIP begins, and so an .xlsx workbook. */
const isZip = (bytes: Uint8Array) =>
  bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4

async function readWorkbook(bytes: Uint8Array): Promise<FillRead> {
  // Loaded only now, so the library is in no page until a workbook is chosen. A load that fails
  // (offline, a new deploy) says nothing about the file: it is left to reject.
  const { excelGrids } = await import('./excel')
  try {
    return listsOf(await excelGrids(bytes, 2))
  } catch {
    return refused('unreadable')
  }
}

/** UTF-8 with or without the mark, UTF-16 with one, else what Bulgarian Excel writes. */
function decode(bytes: Uint8Array): string | null {
  const [first, second, third] = bytes
  const marked =
    first === 0xef && second === 0xbb && third === 0xbf
      ? 'utf-8'
      : first === 0xff && second === 0xfe
        ? 'utf-16le'
        : first === 0xfe && second === 0xff
          ? 'utf-16be'
          : null
  try {
    // The decoder takes the mark off.
    return new TextDecoder(marked ?? 'utf-8', { fatal: true }).decode(bytes)
  } catch {
    return marked === null ? new TextDecoder('windows-1251').decode(bytes) : null
  }
}

function readJson(text: string): FillRead {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return refused('unreadable')
  }
  const list = JsonList.safeParse(json)
  if (!list.success) return refused('unreadable')
  const { attributes, staff_only: staff = [] } = list.data
  const named =
    attributes &&
    Object.fromEntries(
      Object.entries(attributes).map(([key, name]) => [
        key,
        staff.includes(key) ? name.replace(/\s+·\s+[^·]*$/, '') : name,
      ]),
    )
  const tableIn = (rows: z.output<typeof JsonList>['items'] = []) => {
    // "" is no heading.
    const all = new Set(rows.flatMap((row) => Object.keys(row)).filter((key) => key.trim() !== ''))
    const keys = upToLimit([...all], (key) => key)
    const table = tableOf([keys, ...rows.map((row) => keys.map((key) => String(row[key] ?? '')))])
    return table && named ? { ...table, named } : table
  }
  return within({ items: tableIn(list.data.items), sections: tableIn(list.data.sections) })
}

interface Parsed {
  readonly records: string[][]
  /** A quoted cell was never closed: the file is cut off or broken. */
  readonly open: boolean
}

function parseCsv(text: string, delimiter: string): Parsed {
  const records: string[][] = []
  // A quoted cell, or what runs up to the next delimiter or line end; then what ended it.
  const token = new RegExp(
    `("(?:[^"]|"")*(")?)?([^${delimiter}\\r\\n]*)(${delimiter}|\\r\\n|\\r|\\n|$)`,
    'y',
  )
  let record: string[] = []
  let open = false
  while (token.lastIndex < text.length || record.length > 0) {
    const [, quoted, closed, rest = '', end = ''] = token.exec(text) ?? []
    if (quoted === undefined) record.push(rest)
    else {
      open ||= closed === undefined
      record.push(
        quoted.slice(1, closed === undefined ? undefined : -1).replaceAll('""', '"') + rest,
      )
    }
    if (end !== delimiter) {
      records.push(record)
      record = []
    }
  }
  return { records, open }
}

const DELIMITERS = [';', '\t', ',']
const OWN_DELIMITER = new RegExp(`${OWN_KEY}"?(?<delimiter>[;,\\t])`)

/**
 * A list Restro wrote shows its delimiter after its first key, however Excel saved it again. In
 * any other, it is the one that gives the most of the lines one and the same number of cells.
 */
function delimiterOf(text: string): string {
  const own = OWN_DELIMITER.exec(text)?.groups?.delimiter
  if (own !== undefined) return own
  let best = { delimiter: ';', share: 0, cells: 0 }
  for (const delimiter of DELIMITERS) {
    const { records } = parseCsv(text, delimiter)
    const filled = records.filter((record) => record.some((cell) => cell.trim() !== ''))
    const counts = new Map<number, number>()
    for (const { length } of filled) {
      if (length > 1) counts.set(length, (counts.get(length) ?? 0) + 1)
    }
    for (const [cells, lines] of counts) {
      const share = lines / filled.length
      if (share > best.share || (share === best.share && cells > best.cells)) {
        best = { delimiter, share, cells }
      }
    }
  }
  return best.delimiter
}

function csvGrid(text: string): string[][] | null {
  const { records, open } = parseCsv(text, delimiterOf(text))
  return open ? null : records
}

/** Those of the venue's attributes are not counted: a venue has as many as it made (#1448). */
const counted = (headings: readonly string[]) =>
  headings.filter((heading) => !isAttributeHeading(heading)).length

/** The columns up to one over the limit, which is enough to refuse them. */
function upToLimit<T>(columns: readonly T[], headingOf: (column: T) => string): T[] {
  let room = FILL_LIMITS.columns + 1
  return columns.filter((column) => {
    if (isAttributeHeading(headingOf(column))) return true
    room -= 1
    return room >= 0
  })
}

/**
 * The headings are the first row with text in two cells or more; in a list of one column, the
 * first row with text. A column with no heading and no text is not one. Of a list with too many
 * columns only one over the limit is kept, for `within` to refuse it.
 */
function tableOf(grid: readonly (readonly string[])[]): FillTable | undefined {
  const filled = (row: readonly string[]) => row.filter((cell) => cell.trim() !== '').length
  let at = grid.findIndex((row) => filled(row) > 1)
  if (at < 0) at = grid.findIndex((row) => filled(row) > 0)
  const headings = grid[at]?.map(unmarked)
  if (headings === undefined) return undefined
  const rows = grid.slice(at + 1).filter((row) => filled(row) > 0)
  const withText = new Set<number>()
  for (const row of [headings, ...rows]) {
    row.forEach((cell, column) => {
      if (cell.trim() !== '') withText.add(column)
    })
  }
  const columns = upToLimit(
    [...withText].sort((a, b) => a - b),
    (column) => headings[column] ?? '',
  )
  const cut = (row: readonly string[]) => columns.map((column) => row[column] ?? '')
  return { headings: cut(headings), rows: rows.map(cut) }
}

/**
 * The lists of a file, by their headings: one that doesn't say is about items. A second sheet counts
 * only when it is the other list; any other is not read, as before there were two.
 */
function listsOf(grids: readonly (readonly (readonly string[])[])[]): FillRead {
  const [first, second] = grids.map(tableOf)
  if (first === undefined) return refused('no_headings')
  const list = listOf(first.headings)
  const other = second && listOf(second.headings)
  const tables: Partial<Record<FillListName, FillTable>> = { [list ?? 'items']: first }
  if (other !== undefined && other !== (list ?? 'items')) tables[other] = second
  return within(tables)
}

/** The lists, unless there is none or they are too long together. */
function within(tables: { [list in FillListName]?: FillTable | undefined }): FillRead {
  const found = Object.entries(tables).filter(([, table]) => table !== undefined)
  if (found.length === 0) return refused('no_headings')
  if (found.some(([, table]) => counted(table?.headings ?? []) > FILL_LIMITS.columns)) {
    return refused('too_many_columns')
  }
  // Items and sections each have this many: a section's row takes no room from the items.
  return found.some(([, table]) => (table?.rows.length ?? 0) > FILL_LIMITS.rows)
    ? refused('too_many_rows')
    : { ok: true, ...Object.fromEntries(found) }
}
