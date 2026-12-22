// The files Restro writes and reads, on their real bytes (D208). Everything here is made up (D190).
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { rowsOfTable, suggestColumns } from './columns'
import { FILL_COLUMNS, fillFileName } from './file'
import { type FillTable, readFillList } from './read'
import { FILL_LIMITS, type FillList, type FillListItem, type FillRow } from './rows'
import { type FillWords, writeFillCsv, writeFillJson } from './write'

const LANGUAGES = ['bg_BG', 'en_US'] as const
const ON = { pictures: true }

const WORDS: FillWords = {
  // Labels with what a CSV reader could trip over.
  headings: Object.fromEntries(
    FILL_COLUMNS.map((key) => [key, `Колона, "${key}"; x`]),
  ) as FillWords['headings'],
  unsorted: 'Несортирани',
  yes: 'да',
  no: 'не',
  guide: 'Fill in the empty cells.',
}

const item = (over: Partial<FillListItem>): FillListItem => ({
  code: 'nd_one',
  picture_now: false,
  names: [],
  sections: [],
  ...over,
})

const utf8 = (text: string) => new TextEncoder().encode(text)

async function tableOf(bytes: Uint8Array): Promise<FillTable> {
  const read = await readFillList(bytes)
  if (!read.ok) throw new Error(read.reason)
  return read.table
}

const rowsOf = (table: FillTable) =>
  rowsOfTable(table, suggestColumns(table.headings, LANGUAGES, ON))

describe('a list written and read back', () => {
  /** Whatever a spreadsheet or a CSV reader could trip over. */
  const piece = fc.constantFrom(
    ...'\'=+-@;,\t\r\n"[] .{}'.split(''),
    '\r\n',
    'а',
    'Я',
    'й',
    'x',
    '7',
    '[name];',
    "'=",
    '€',
  )
  const text = fc
    .array(piece, { minLength: 1, maxLength: 12 })
    .map((parts) => parts.join(''))
    .filter((one) => one.trim() !== '')
  const items = fc.array(
    fc.record(
      {
        code: text,
        section: text,
        name: text,
        price: text,
        'description.bg_BG': text,
        'description.en_US': text,
        portion: text,
        'alt.bg_BG': text,
      },
      { requiredKeys: ['code', 'description.bg_BG'] },
    ),
    { minLength: 1, maxLength: 5 },
  )

  it('is the same rows, in both formats', async () => {
    await fc.assert(
      fc.asyncProperty(items, fc.boolean(), async (rows, pictures) => {
        const list: FillList = { languages: LANGUAGES, items: rows.map((row) => item(row)) }
        const expected = rows.map(
          ({ 'alt.bg_BG': alt, ...cells }): FillRow => ({
            ...cells,
            section: cells.section ?? WORDS.unsorted,
            ...(pictures && alt !== undefined ? { 'alt.bg_BG': alt } : {}),
          }),
        )
        for (const write of [writeFillCsv, writeFillJson]) {
          expect(rowsOf(await tableOf(write(list, WORDS, { pictures })))).toEqual(expected)
        }
      }),
    )
  })

  const list: FillList = {
    languages: LANGUAGES,
    items: [item({ name: '=1+1', 'description.bg_BG': '\'-не; "да"\r\nред', picture_now: true })],
  }

  it('writes the CSV as the spec says, and guards what Excel would run', () => {
    const headings = Object.fromEntries(
      FILL_COLUMNS.map((key) => [key, 'H']),
    ) as FillWords['headings']
    const bytes = writeFillCsv(list, { ...WORDS, headings }, { pictures: false })
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes)).toBe(
      'H [code];H [section];H [name];H [price];H [description.bg_BG];H [description.en_US];' +
        'H [portion]\r\n' +
        'nd_one;Несортирани;\'=1+1;;"\'\'-не; ""да""\r\nред";;\r\n',
    )
  })

  it('leaves the picture columns out unless asked for them', async () => {
    const headings = async (pictures: boolean) =>
      (await tableOf(writeFillJson(list, WORDS, { pictures }))).headings
    const without = [
      'code',
      'section',
      'name',
      'price',
      'description.bg_BG',
      'description.en_US',
      'portion',
    ]
    expect(await headings(false)).toEqual(without)
    expect(await headings(true)).toEqual([
      ...without,
      'picture_now',
      'picture',
      'alt.bg_BG',
      'alt.en_US',
    ])
  })

  it('writes the JSON with its guide, every column of every item, and the words', () => {
    const bytes = writeFillJson(list, WORDS, { pictures: true })
    const file = JSON.parse(new TextDecoder().decode(bytes))
    expect(file).toMatchObject({
      format: 'restro-fill',
      version: 1,
      guide: WORDS.guide,
      languages: ['bg_BG', 'en_US'],
    })
    expect(file.items[0]).toMatchObject({
      name: '=1+1',
      picture_now: 'да',
      picture: '',
      portion: '',
    })
  })

  it('takes the mark off in our own list only, however Excel saved it again', async () => {
    const ours = await tableOf(utf8("x [name],y [portion]\r\n'=a,''-b\r\n"))
    expect(rowsOf(ours)).toEqual([{ name: '=a', portion: "'-b" }])
    const theirs = await tableOf(utf8("name,portion\r\n'=a,''-b\r\n"))
    expect(rowsOf(theirs)).toEqual([{ name: "'=a", portion: "''-b" }])
  })

  it('is named for the venue and its day', () => {
    expect(fillFileName('club-demo', '2026-12-22', 'csv')).toBe(
      'restro-menu-club-demo-2026-12-22.csv',
    )
    expect(fillFileName('a b', '2026-12-22', 'json')).toBe('restro-menu-a-b-2026-12-22.json')
  })
})

/** Windows-1251 for ASCII and the letters А to я, which is all the sample holds. */
const windows1251 = (text: string) =>
  Uint8Array.from([...text], (char) => {
    const code = char.charCodeAt(0)
    return code >= 0x410 && code <= 0x44f ? code - 0x410 + 0xc0 : code
  })

function utf16(text: string, littleEnd: boolean): Uint8Array {
  const marked = `\uFEFF${text}`
  const view = new DataView(new ArrayBuffer(marked.length * 2))
  for (let at = 0; at < marked.length; at++) {
    view.setUint16(at * 2, marked.charCodeAt(at), littleEnd)
  }
  return new Uint8Array(view.buffer)
}

describe('a CSV as it comes', () => {
  const sample = (delimiter: string) =>
    [
      ['Име', 'Описание', 'Порция'],
      ['Мохито', '"Ром, лайм; мента\nи сода"', '300 ml'],
      ['Сок', '', ''],
    ]
      .map((row) => row.join(delimiter))
      .join('\r\n')
  const table: FillTable = {
    headings: ['Име', 'Описание', 'Порция'],
    rows: [
      ['Мохито', 'Ром, лайм; мента\nи сода', '300 ml'],
      ['Сок', '', ''],
    ],
  }

  it.each([';', ',', '\t'])('reads %j between cells', async (delimiter) => {
    expect(await tableOf(utf8(sample(delimiter)))).toEqual(table)
  })

  it.each([
    ['UTF-8 without the mark', utf8],
    ['UTF-8 with it', (text: string) => utf8(`\uFEFF${text}`)],
    ['UTF-16, little end first', (text: string) => utf16(text, true)],
    ['UTF-16, big end first', (text: string) => utf16(text, false)],
    ['Windows-1251', windows1251],
  ] as const)('reads %s', async (_name, encode) => {
    expect(await tableOf(encode(sample(';')))).toEqual(table)
  })

  it('takes the headings under a title, and leaves out empty lines and columns', async () => {
    const text = 'Меню на бара, лято;;;\n\nИме;Порция;;\nМохито;300 ml;;\n;;;\n'
    expect(await tableOf(utf8(text))).toEqual({
      headings: ['Име', 'Порция'],
      rows: [['Мохито', '300 ml']],
    })
  })

  it('reads a list of one column', async () => {
    expect(await tableOf(utf8('name\nМохито\nСок\n'))).toEqual({
      headings: ['name'],
      rows: [['Мохито'], ['Сок']],
    })
  })

  const reason = async (bytes: Uint8Array) => {
    const read = await readFillList(bytes)
    return read.ok ? 'read' : read.reason
  }

  it('refuses the whole file, with one reason', async () => {
    const rows = (count: number) => utf8(`name;portion\n${'a;b\n'.repeat(count)}`)
    expect(await reason(rows(FILL_LIMITS.rows))).toBe('read')
    expect(await reason(rows(FILL_LIMITS.rows + 1))).toBe('too_many_rows')
    expect(await reason(new Uint8Array(FILL_LIMITS.listBytes + 1))).toBe('too_big')
    expect(await reason(utf8(''))).toBe('no_headings')
    expect(await reason(utf8(';;\r\n \r\n'))).toBe('no_headings')
    for (const broken of [
      utf8('name;description\nМохито;"Бял ром\nСок;Ябълка\n'),
      utf8('{"format":"restro-fill","version":1,"items":[{"name":"a"'),
      utf8('{"items":[]}'),
      utf8('{"format":"restro-fill","version":1,"items":[{"name":["a"]}]}'),
      // The start of a ZIP, and a UTF-8 file with its mark cut inside a letter.
      Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0, 0]),
      Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0xd0]),
    ]) {
      expect(await reason(broken), new TextDecoder().decode(broken)).toBe('unreadable')
    }
  })

  it('takes a JSON somebody else filled in: missing keys, numbers, nulls', async () => {
    const text = JSON.stringify({
      format: 'restro-fill',
      version: 1,
      items: [{ name: 'Мохито' }, { name: 'Сок', portion: 250, price: null }],
    })
    expect(await tableOf(utf8(text))).toEqual({
      headings: ['name', 'portion', 'price'],
      rows: [
        ['Мохито', '', ''],
        ['Сок', '250', ''],
      ],
    })
  })
})
