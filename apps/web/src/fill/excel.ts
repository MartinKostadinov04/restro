// An Excel list as a grid of texts, each cell as the person sees it (D208). The only file that
// imports the library, and read.ts loads it only when a workbook is chosen.
import readXlsxFile, { type Cell } from 'read-excel-file/browser'

/** A number as the file stores it, kept apart from a text until its format is put on. */
interface Stored {
  readonly stored: string
}

/** The first `most` sheets that have any text. Rejects for a file that cannot be read whole. */
export async function excelGrids(bytes: Uint8Array, most: number): Promise<string[][][]> {
  const sheets = await readXlsxFile<Stored>(bytes, {
    detailed: true,
    // A cell keeps its spaces and line breaks.
    trim: false,
    parseNumber: (stored) => ({ stored }),
  })
  const grids: string[][][] = []
  for (const { cells } of sheets) {
    if (grids.length === most) break
    const grid = cells.map((row) => row.map(shown))
    if (grid.some((row) => row.some((text) => text.trim() !== ''))) grids.push(grid)
  }
  return grids
}

/** Excel's own percent formats, which a file names by a number alone. Without them 40% reads 0.4. */
const EXCEL_PERCENT: ReadonlyMap<number | undefined, string> = new Map([
  [9, '0%'],
  [10, '0.00%'],
])

/** An empty cell, an error and a formula with no stored result all come as `null`. */
function shown({ value, formatId, format = EXCEL_PERCENT.get(formatId) }: Cell<Stored>): string {
  if (value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (value instanceof Date) return dateText(value)
  return numberText(value.stored, format)
}

const two = (part: number) => String(part).padStart(2, '0')

/** A workbook's date has no time zone: the library gives it as UTC. */
const dateText = (date: Date) =>
  `${two(date.getUTCDate())}.${two(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`

// A format's pieces: quoted text, an escaped character, padding, a bracket, or one character.
const TOKEN = /"[^"]*"|\\.|[_*].|\[[^\]]*\]|General|E[+-]|./gsu
/** Where the number goes. */
const PLACES: ReadonlySet<string> = new Set(['0', '#', '@', 'General'])
/** What Excel shows as it is, without quotes. */
const BARE: ReadonlySet<string> = new Set([' ', '-', '+', '(', ')', '$', '€'])

function literal(token: string): string {
  if (token.startsWith('"')) return token.slice(1, -1)
  if (token.startsWith('\\')) return token.slice(1)
  return BARE.has(token) ? token : ''
}

const literals = (tokens: readonly string[]) => tokens.map(literal).join('')

/**
 * A number with the literal text of its format around it: 90 shown as `0\ "ml"` is "90 ml". Only
 * that text is taken from a format, and its percent sign, which makes 0.048 read "4.8%": its
 * decimals and its thousands are not.
 */
function numberText(stored: string, format?: string): string {
  const number = Number(stored)
  if (!Number.isFinite(number)) throw new Error('not a number')
  // Excel shows 15 significant digits: 0.1+0.2, stored as 0.30000000000000004, reads 0.3.
  const plain = Number(number.toPrecision(15))
  if (format === undefined) return String(plain)
  // Sections, in this order: positive, negative, zero.
  const sections: string[][] = [[]]
  for (const [token] of format.matchAll(TOKEN)) {
    if (token === ';') sections.push([])
    else sections.at(-1)?.push(token)
  }
  const own = plain < 0 && sections.length > 1 ? 1 : plain === 0 && sections.length > 2 ? 2 : 0
  const tokens = sections[own] ?? []
  // The sign on its own, not one in quotes or behind a backslash.
  const percent = tokens.includes('%')
  const value = percent ? Number((plain * 100).toPrecision(15)) : plain
  const at = tokens.findIndex((token) => PLACES.has(token))
  // A section with no place for the number shows its text alone.
  if (at < 0) return literals(tokens).trim()
  // A negative section brings its own sign.
  const sign = value < 0 && own === 0 ? '-' : ''
  const before = literals(tokens.slice(0, at))
  // What stands between digits, as in 000-000, belongs to neither side.
  const after = literals(tokens.slice(tokens.findLastIndex((token) => PLACES.has(token)) + 1))
  return `${sign}${before}${Math.abs(value)}${after}${percent ? '%' : ''}`.trim()
}
