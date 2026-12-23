// Excel lists, read from real .xlsx bytes the test makes itself (D208). Everything is made up (D190).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

import { describe, expect, it, vi } from 'vitest'

import { type FillTable, readFillList } from './read'
import { FILL_LIMITS } from './rows'

/** A ZIP of deflated entries: local headers, the central directory, its end. */
function zip(files: Readonly<Record<string, string>>): Uint8Array {
  const locals: Buffer[] = []
  const entries: Buffer[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    const packed = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    // The version needed, flags, method, time, date, CRC, both sizes and the name's length.
    local.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, Buffer.from(name), packed)
    entries.push(entry, Buffer.from(name))
    offset += local.length + name.length + packed.length
  }
  const directory = Buffer.concat(entries)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length / 2, 8)
  end.writeUInt16LE(entries.length / 2, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')

/** A cell's XML, less its `<c>`: its attributes and what is inside. */
interface Cell {
  readonly attributes?: string
  readonly inner?: string
}

const text = (value: string): Cell => ({
  attributes: ' t="inlineStr"',
  inner: `<is><t xml:space="preserve">${escaped(value)}</t></is>`,
})
/** A number as stored, shown with the format at `style` in `FORMATS`, counted from 1. */
const num = (stored: number | string, style = 0): Cell => ({
  attributes: ` s="${style}"`,
  inner: `<v>${stored}</v>`,
})

/** Style 1 onwards. A string is a format of the file's own; a number is one of Excel's. */
const FORMATS = [
  '0\\ "ml"',
  '"около "0',
  '0" ml";\\-0" ml";"няма"',
  '[$-402][Red]\\€\\ #,##0_);\\([$-402]\\€\\ #,##0\\)',
  '0 "g"',
  '000\\-0.0" cl"',
  14,
] as const
const [ML, ABOUT, SECTIONS, EURO, GRAMS, DASHED, DATE] = [1, 2, 3, 4, 5, 6, 7]

const STYLES = `<styleSheet><numFmts>${FORMATS.map((format, at) =>
  typeof format === 'string'
    ? `<numFmt numFmtId="${164 + at}" formatCode="${escaped(format)}"/>`
    : '',
).join('')}</numFmts><cellXfs><xf numFmtId="0"/>${FORMATS.map(
  (format, at) => `<xf numFmtId="${typeof format === 'number' ? format : 164 + at}"/>`,
).join('')}</cellXfs></styleSheet>`

const sheetXml = (rows: readonly (readonly Cell[])[]) =>
  `<worksheet><sheetData>${rows
    .map(
      (row, at) =>
        `<row r="${at + 1}">${row
          .map(
            ({ attributes = '', inner = '' }, column) =>
              `<c r="${String.fromCharCode(65 + column)}${at + 1}"${attributes}>${inner}</c>`,
          )
          .join('')}</row>`,
    )
    .join('')}</sheetData></worksheet>`

const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function workbookFiles(sheets: readonly string[], shared: readonly string[] = []) {
  const relation = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="${RELATIONS}/${type}" Target="${target}"/>`
  return {
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="xml" ContentType="application/xml"/></Types>',
    'xl/workbook.xml': `<workbook xmlns:r="${RELATIONS}"><sheets>${sheets
      .map((_, at) => `<sheet name="S${at + 1}" sheetId="${at + 1}" r:id="rId${at + 1}"/>`)
      .join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${sheets
      .map((_, at) => relation(`rId${at + 1}`, 'worksheet', `worksheets/sheet${at + 1}.xml`))
      .join('')}${relation('rId90', 'styles', 'styles.xml')}${relation(
      'rId91',
      'sharedStrings',
      'sharedStrings.xml',
    )}</Relationships>`,
    'xl/styles.xml': STYLES,
    'xl/sharedStrings.xml': `<sst>${shared
      .map((one) => `<si><t xml:space="preserve">${escaped(one)}</t></si>`)
      .join('')}</sst>`,
    ...Object.fromEntries(sheets.map((xml, at) => [`xl/worksheets/sheet${at + 1}.xml`, xml])),
  }
}

const workbook = (...sheets: (readonly (readonly Cell[])[])[]) =>
  zip(workbookFiles(sheets.map(sheetXml)))

async function tableOf(bytes: Uint8Array): Promise<FillTable> {
  const read = await readFillList(bytes)
  if (!read.ok) throw new Error(read.reason)
  return read.table
}

const reason = async (bytes: Uint8Array) => {
  const read = await readFillList(bytes)
  return read.ok ? 'read' : read.reason
}

/** What each cell reads as, one to a row under a heading. */
async function shownAs(...cells: Cell[]): Promise<string[]> {
  const rows = cells.map((cell, at) => [text(String(at)), cell])
  const table = await tableOf(workbook([[text('n'), text('value')], ...rows]))
  return table.rows.map((row) => row[1] ?? '')
}

const HEADINGS = [text('Име'), text('Порция')]

describe('an Excel list', () => {
  it('takes the headings under a title, and keeps line breaks and spaces', async () => {
    const bytes = workbook([
      [text('Меню на бара')],
      [],
      HEADINGS,
      [text('  Мохито '), text('лед\nи мента')],
    ])
    expect(await tableOf(bytes)).toEqual({
      headings: ['Име', 'Порция'],
      rows: [['  Мохито ', 'лед\nи мента']],
    })
  })

  it('reads shared texts, as Excel saves them', async () => {
    const at = (index: number): Cell => ({ attributes: ' t="s"', inner: `<v>${index}</v>` })
    const bytes = zip(
      workbookFiles(
        [
          sheetXml([
            [at(0), at(1)],
            [at(2), at(1)],
          ]),
        ],
        ['name', 'portion', 'Сок'],
      ),
    )
    expect(await tableOf(bytes)).toEqual({
      headings: ['name', 'portion'],
      rows: [['Сок', 'portion']],
    })
  })

  it('takes the first sheet that has any text', async () => {
    const bytes = workbook([], [[text('  ')]], [HEADINGS, [text('Сок'), text('1 л')]], [HEADINGS])
    expect((await tableOf(bytes)).rows).toEqual([['Сок', '1 л']])
    expect(await reason(workbook([]))).toBe('no_headings')
  })

  it('writes a number as it is shown, with the text of its format', async () => {
    expect(
      await shownAs(
        num('0.30000000000000004'),
        num('1234567.5'),
        num(90, ML),
        num(5, ABOUT),
        num(-5, ABOUT),
        num(330, SECTIONS),
        num(-2, SECTIONS),
        num(0, SECTIONS),
        num(12, EURO),
        num(-12, EURO),
        num(250, GRAMS),
        num(1234, DASHED),
      ),
    ).toEqual([
      '0.3',
      '1234567.5',
      '90 ml',
      'около 5',
      '-около 5',
      '330 ml',
      '-2 ml',
      'няма',
      '€ 12',
      '(€ 12)',
      '250 g',
      '1234 cl',
    ])
  })

  it('writes a date by its day, a yes/no in a word, and nothing for an error', async () => {
    const day = (Date.UTC(2026, 11, 22) - Date.UTC(1899, 11, 30)) / 86_400_000
    expect(
      await shownAs(
        num(day, DATE),
        num(day + 0.75, DATE),
        { attributes: ' t="b"', inner: '<v>1</v>' },
        { attributes: ' t="e"', inner: '<f>1/0</f><v>#DIV/0!</v>' },
        { inner: '<f>1+2</f><v>3</v>' },
        { attributes: ' t="str"', inner: '<f>"a"&amp;"b"</f><v>ab</v>' },
        { inner: '<f>A1</f>' },
        { attributes: ' t="str"', inner: '<f>A1</f>' },
        {},
      ),
    ).toEqual(['22.12.2026', '22.12.2026', 'TRUE', '', '3', 'ab', '', '', ''])
  })

  const sample = [HEADINGS, [text('Мохито'), num(300, ML)], [text('Сок'), num(250, ML)]]

  it('refuses a file cut off anywhere, never giving a part of its rows', async () => {
    const bytes = workbook(sample)
    expect(await reason(bytes)).toBe('read')
    for (const length of [4, 30, bytes.length >> 2, bytes.length >> 1, bytes.length - 30]) {
      expect(await reason(bytes.slice(0, length)), String(length)).toBe('unreadable')
    }
    expect(await reason(bytes.slice(0, -1))).toBe('unreadable')
  })

  it('refuses a damaged sheet', async () => {
    const xml = sheetXml(sample)
    for (const damaged of [
      xml.slice(0, xml.indexOf('</row>') + '</row>'.length),
      xml.slice(0, xml.length >> 1),
      xml.slice(0, -1),
      xml.replace('</c>', '</x>'),
    ]) {
      expect(await reason(zip(workbookFiles([damaged]))), damaged).toBe('unreadable')
    }
  })

  it('refuses an old .xls, and too many rows', async () => {
    const old = new Uint8Array(512)
    old.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    expect(await reason(old)).toBe('unreadable')
    const rows = Array.from({ length: FILL_LIMITS.rows }, () => [text('Сок'), text('1 л')])
    expect(await reason(workbook([HEADINGS, ...rows]))).toBe('read')
    expect(await reason(workbook([HEADINGS, ...rows, rows[0] ?? []]))).toBe('too_many_rows')
  })

  it('does not blame the file when the reader cannot be loaded', async () => {
    vi.resetModules()
    vi.doMock('./excel', () => {
      throw new Error('offline')
    })
    try {
      const fresh = await import('./read')
      await expect(fresh.readFillList(workbook(sample))).rejects.toThrow()
    } finally {
      vi.doUnmock('./excel')
      vi.resetModules()
    }
  })
})

describe('the Excel library stays out of every page until a workbook is chosen', () => {
  const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

  function sources(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path)
      return /\.(ts|tsx|js|mjs)$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
    })
  }

  const files = ['apps/web/src', 'apps/web/app', 'packages'].flatMap(sources)
  const having = (pattern: RegExp) =>
    files.filter((file) => pattern.test(readFileSync(join(ROOT, file), 'utf8')))

  it('only excel.ts names it', () => {
    expect(having(/['"]read-excel-file/)).toEqual(['apps/web/src/fill/excel.ts'])
  })

  it('only read.ts reaches excel.ts, and only when it needs it', () => {
    const reaching = /['"](?:\.|@\/fill|(?:\.\.\/)+fill)\/excel['"]/
    expect(having(reaching)).toEqual(['apps/web/src/fill/read.ts'])
    const read = readFileSync(join(ROOT, 'apps/web/src/fill/read.ts'), 'utf8')
    expect(read.match(new RegExp(reaching, 'g'))).toHaveLength(1)
    expect(read).toContain("await import('./excel')")
  })
})
