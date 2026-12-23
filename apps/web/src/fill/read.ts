// A list as a person gives it back, from its bytes to a table of headings and cells (D208; spec
// "The file"). Runs in the browser. A file is read whole or refused: never a part of its rows.
import { FILL_COLUMNS, JsonList } from './file'
import { FILL_LIMITS } from './rows'

export interface FillTable {
  readonly headings: readonly string[]
  /** The rows under the headings that hold text, each as long as `headings`. */
  readonly rows: readonly (readonly string[])[]
}

export type FillRefusal = 'too_big' | 'too_many_rows' | 'unreadable' | 'no_headings'

export type FillRead =
  | { readonly ok: true; readonly table: FillTable }
  | { readonly ok: false; readonly reason: FillRefusal }

const refused = (reason: FillRefusal): FillRead => ({ ok: false, reason })

/** Async, so that a reader loaded only when its kind of file is chosen fits behind it. */
export async function readFillList(bytes: Uint8Array): Promise<FillRead> {
  if (bytes.length > FILL_LIMITS.listBytes) return refused('too_big')
  if (isZip(bytes)) return readWorkbook(bytes)
  const text = decode(bytes)
  // A NUL is in no text file: an old .xls workbook, a picture, UTF-16 without its mark.
  if (text === null || text.includes('\0')) return refused('unreadable')
  const grid = text.trimStart().startsWith('{') ? jsonGrid(text) : csvGrid(text)
  return grid === null ? refused('unreadable') : tableOf(grid)
}

/** How a ZIP begins, and so an .xlsx workbook. */
const isZip = (bytes: Uint8Array) =>
  bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4

async function readWorkbook(bytes: Uint8Array): Promise<FillRead> {
  // Loaded only now, so the library is in no page until a workbook is chosen. A load that fails
  // (offline, a new deploy) says nothing about the file: it is left to reject.
  const { excelGrid } = await import('./excel')
  try {
    return tableOf(await excelGrid(bytes))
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

function jsonGrid(text: string): string[][] | null {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  const list = JsonList.safeParse(json)
  if (!list.success) return null
  const { items } = list.data
  const keys = [...new Set(items.flatMap((item) => Object.keys(item)))]
  return [keys, ...items.map((item) => keys.map((key) => String(item[key] ?? '')))]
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
const OWN_DELIMITER = new RegExp(
  `\\[(?:${FILL_COLUMNS.join('|').replaceAll('.', '\\.')})\\]"?([;,\\t])`,
)

/**
 * A list Restro wrote shows its delimiter after its first key, however Excel saved it again. In
 * any other, it is the one that gives the most of the lines one and the same number of cells.
 */
function delimiterOf(text: string): string {
  const own = OWN_DELIMITER.exec(text)?.[1]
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

/**
 * The headings are the first row with text in two cells or more; in a list of one column, the
 * first row with text. A column with no heading and no text is not one.
 */
function tableOf(grid: readonly (readonly string[])[]): FillRead {
  const filled = (row: readonly string[]) => row.filter((cell) => cell.trim() !== '').length
  let at = grid.findIndex((row) => filled(row) > 1)
  if (at < 0) at = grid.findIndex((row) => filled(row) > 0)
  const headings = grid[at]
  if (headings === undefined) return refused('no_headings')
  const rows = grid.slice(at + 1).filter((row) => filled(row) > 0)
  if (rows.length > FILL_LIMITS.rows) return refused('too_many_rows')
  const width = rows.reduce((most, row) => Math.max(most, row.length), headings.length)
  const columns = Array.from({ length: width }, (_, column) => column).filter((column) =>
    [headings, ...rows].some((row) => (row[column] ?? '').trim() !== ''),
  )
  const cut = (row: readonly string[]) => columns.map((column) => row[column] ?? '')
  return { ok: true, table: { headings: cut(headings), rows: rows.map(cut) } }
}
