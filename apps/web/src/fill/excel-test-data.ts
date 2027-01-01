// Real .xlsx bytes made by hand, for the tests of Excel lists (D208).
import { crc32, deflateRawSync } from 'node:zlib'

/** A ZIP of deflated entries: local headers, the central directory, its end. */
export function zip(files: Readonly<Record<string, string>>): Uint8Array {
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
export interface Cell {
  readonly attributes?: string
  readonly inner?: string
}

export const text = (value: string): Cell => ({
  attributes: ' t="inlineStr"',
  inner: `<is><t xml:space="preserve">${escaped(value)}</t></is>`,
})
/** A number as stored, shown with the format at `style` in `FORMATS`, counted from 1. */
export const num = (stored: number | string, style = 0): Cell => ({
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
  10,
  '0"%"',
  '0.0%',
] as const
export const [ML, ABOUT, SECTIONS, EURO, GRAMS, DASHED, DATE, PERCENT, SIGN, OWN_PERCENT] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
]

const STYLES = `<styleSheet><numFmts>${FORMATS.map((format, at) =>
  typeof format === 'string'
    ? `<numFmt numFmtId="${164 + at}" formatCode="${escaped(format)}"/>`
    : '',
).join('')}</numFmts><cellXfs><xf numFmtId="0"/>${FORMATS.map(
  (format, at) => `<xf numFmtId="${typeof format === 'number' ? format : 164 + at}"/>`,
).join('')}</cellXfs></styleSheet>`

export const sheetXml = (rows: readonly (readonly Cell[])[]) =>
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

export function workbookFiles(sheets: readonly string[], shared: readonly string[] = []) {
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

export const workbook = (...sheets: (readonly (readonly Cell[])[])[]) =>
  zip(workbookFiles(sheets.map(sheetXml)))
