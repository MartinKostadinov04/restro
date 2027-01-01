// The files Restro writes and reads, on their real bytes (D208). Everything here is made up (D190).
import type { FillListName } from '@restro/core'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { headingAt, optionsNowOf, rowsOfTable, suggestColumns } from './columns'
import { FILL_COLUMNS, type FillTable, fillFileName } from './file'
import { readNames } from './options'
import { readFillList } from './read'
import {
  FILL_LIMITS,
  type FillAttribute,
  type FillList,
  type FillListItem,
  type FillRow,
} from './rows'
import { type FillWords, writeFillCsv, writeFillJson } from './write'

const LANGUAGES = ['bg_BG', 'en_US'] as const

const WORDS: FillWords = {
  // Labels with what a CSV reader could trip over.
  headings: Object.fromEntries(
    FILL_COLUMNS.map((key) => [key, `Колона, "${key}"; x`]),
  ) as FillWords['headings'],
  unsorted: 'Несортирани',
  yes: 'да',
  no: 'не',
  staffOnly: 'Вижда го само персоналът',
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
  const table = read.items ?? read.sections
  if (table === undefined) throw new Error('no table')
  return table
}

const rowsOf = (table: FillTable, list: FillListName = 'items') =>
  rowsOfTable(table, suggestColumns(table.headings, LANGUAGES, list))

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
        'menu_name.en_US': text,
        abv: text,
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
      fc.asyncProperty(items, async (rows) => {
        const list: FillList = {
          languages: LANGUAGES,
          items: rows.map((row) => item(row)),
          sections: [],
          tags: [],
          attributes: [],
        }
        const expected = rows.map(
          (cells): FillRow => ({ ...cells, section: cells.section ?? WORDS.unsorted }),
        )
        for (const write of [writeFillCsv, writeFillJson]) {
          expect(rowsOf(await tableOf(write(list, WORDS)))).toEqual(expected)
        }
      }),
    )
  })

  const list: FillList = {
    languages: LANGUAGES,
    items: [item({ name: '=1+1', 'description.bg_BG': '\'-не; "да"\r\nред', picture_now: true })],
    sections: [{ code: 'nd_s', section: 'Напитки', 'section_name.en_US': 'Drinks', names: [] }],
    tags: [],
    attributes: [],
  }

  it('writes the CSV as the spec says, and guards what Excel would run', () => {
    const headings = Object.fromEntries(
      FILL_COLUMNS.map((key) => [key, 'H']),
    ) as FillWords['headings']
    const bytes = writeFillCsv(list, { ...WORDS, headings })
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes)).toBe(
      'H [code];H [section];H [name];H [price];H [menu_name.bg_BG];H [menu_name.en_US];H [abv];' +
        'H [description.bg_BG];H [description.en_US];' +
        'H [portion];H [options_now];H [options.bg_BG];H [options.en_US];' +
        'H [allergens];H [labels];H [picture_now];H [picture];H [alt.bg_BG];H [alt.en_US]\r\n' +
        'nd_one;Несортирани;\'=1+1;;;;;"\'\'-не; ""да""\r\nред";;;;;;;;да;;;\r\n',
    )
  })

  it('has the picture columns after the others', async () => {
    expect((await tableOf(writeFillJson(list, WORDS))).headings).toEqual([
      'code',
      'section',
      'name',
      'price',
      'menu_name.bg_BG',
      'menu_name.en_US',
      'abv',
      'description.bg_BG',
      'description.en_US',
      'portion',
      'options_now',
      'options.bg_BG',
      'options.en_US',
      'allergens',
      'labels',
      'picture_now',
      'picture',
      'alt.bg_BG',
      'alt.en_US',
    ])
  })

  describe('the venue’s attributes (#1448)', () => {
    const [GRAPE, SOIL] = ['g', 's'].map((one) => `attr_${one.repeat(24)}` as const) as [
      `attr_${string}`,
      `attr_${string}`,
    ]
    const some = (count: number): FillAttribute[] =>
      Array.from({ length: count }, (_, at) => ({
        key: `attr_${String(at).padStart(24, '0')}`,
        label: { bg_BG: `Атрибут ${at}` },
        guestsSee: true,
      }))
    const attributes: FillAttribute[] = [
      { key: GRAPE, label: { bg_BG: 'Сорт; "грозде"', en_US: 'Grape' }, guestsSee: true },
      { key: SOIL, label: { bg_BG: 'Почва' }, guestsSee: false },
    ]
    const cells = { [`${GRAPE}.bg_BG`]: '=Мавруд', [`${SOIL}.en_US`]: '-Clay; "red"' }
    const one = item({ name: 'Вино', ...cells })
    const withThem: FillList = { ...list, items: [one, item({ code: 'nd_two' })], attributes }

    it.each([
      ['CSV', writeFillCsv],
      ['JSON', writeFillJson],
    ])('have a column for each language, last, which a %s reads back', async (_, write) => {
      const table = await tableOf(write(withThem, WORDS))
      const meanings = suggestColumns(table.headings, LANGUAGES, 'items', undefined, attributes)
      expect(meanings.slice(-4)).toEqual([
        `${GRAPE}.bg_BG`,
        `${GRAPE}.en_US`,
        `${SOIL}.bg_BG`,
        `${SOIL}.en_US`,
      ])
      expect(rowsOfTable(table, meanings)).toEqual([
        { code: 'nd_one', section: 'Несортирани', name: 'Вино', ...cells },
      ])
    })

    it('are named once in the JSON, whose columns are their keys', async () => {
      const bytes = writeFillJson(withThem, WORDS)
      const names = { [GRAPE]: 'Сорт; "грозде"', [SOIL]: 'Почва' }
      expect(JSON.parse(new TextDecoder().decode(bytes)).attributes).toEqual({
        ...names,
        [SOIL]: `Почва · ${WORDS.staffOnly}`,
      })
      const table = await tableOf(bytes)
      expect(table.named).toEqual(names)
      expect(headingAt(table, table.headings.indexOf(`${GRAPE}.en_US`))).toBe('Сорт; "грозде", EN')
    })

    it('that only staff see are marked in both files, and still known', async () => {
      const marked: FillList = {
        ...withThem,
        attributes: withThem.attributes.map((one) => ({ ...one, guestsSee: one.key !== GRAPE })),
      }
      const csv = new TextDecoder().decode(writeFillCsv(marked, WORDS))
      expect(csv).toContain(`[${GRAPE}.en_US] · ${WORDS.staffOnly}`)
      expect(csv).not.toContain(`[${SOIL}.en_US] ·`)
      const json = JSON.parse(new TextDecoder().decode(writeFillJson(marked, WORDS)))
      expect(json.attributes[GRAPE]).toBe(`Сорт; "грозде" · ${WORDS.staffOnly}`)
      for (const write of [writeFillCsv, writeFillJson]) {
        const table = await tableOf(write(marked, WORDS))
        expect(table.headings.filter((heading) => heading.includes(WORDS.staffOnly))).toEqual([])
        expect(table.named?.[GRAPE]).toBe(write === writeFillJson ? 'Сорт; "грозде"' : undefined)
      }
    })

    it('may be more than the columns a file may have', async () => {
      const many: FillList = { ...withThem, attributes: some(FILL_LIMITS.columns) }
      const filled = { ...many, items: [item({ [`${many.attributes[99]?.key}.en_US`]: 'Last' })] }
      for (const write of [writeFillCsv, writeFillJson]) {
        const { headings, rows } = await tableOf(write(filled, WORDS))
        const at = headings.findIndex((heading) =>
          heading.includes(`${many.attributes[99]?.key}.en_US`),
        )
        expect(rows[0]?.[at]).toBe('Last')
      }
      // A person's own columns are still counted.
      const own = `name${';c'.repeat(FILL_LIMITS.columns)}\na${';b'.repeat(FILL_LIMITS.columns)}`
      expect(await readFillList(utf8(own))).toMatchObject({ ok: false })
    })
  })

  it('writes the JSON with its guide, every column of every item, and the words', () => {
    const bytes = writeFillJson(list, WORDS)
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
    expect(file.sections).toEqual([
      {
        code: 'nd_s',
        section: 'Напитки',
        'section_name.bg_BG': '',
        'section_name.en_US': 'Drinks',
      },
    ])
  })

  it('reads the sections of a JSON list back, with the items or alone', async () => {
    const both = await readFillList(writeFillJson(list, WORDS))
    if (!both.ok || both.sections === undefined) throw new Error('no sections')
    expect(rowsOf(both.sections, 'sections')).toEqual([
      { code: 'nd_s', section: 'Напитки', 'section_name.en_US': 'Drinks' },
    ])
    const alone = { format: 'restro-fill', version: 1, sections: [{ section: 'a' }] }
    expect(await readFillList(utf8(JSON.stringify(alone)))).toEqual({
      ok: true,
      sections: { headings: ['section'], rows: [['a']] },
    })
    const none = { format: 'restro-fill', version: 1 }
    expect(await readFillList(utf8(JSON.stringify(none)))).toEqual({
      ok: false,
      reason: 'unreadable',
    })
  })

  it('prints the POS’s name as the name that finds the item, and ours in its own column', async () => {
    const named = item({ name: 'Кола', pos_name: 'КОЛА 0.33', 'menu_name.bg_BG': 'Кола' })
    const table = await tableOf(writeFillCsv({ ...list, items: [named] }, WORDS))
    expect(rowsOf(table)).toMatchObject([{ name: 'КОЛА 0.33', 'menu_name.bg_BG': 'Кола' }])
  })

  it('prints the options of the POS to read, and our names of them in a cell that reads back', async () => {
    const options = ['Малка', 'Средна; 0,5 л', 'Голяма'].map((name, at) => ({
      id: `nd_${at}`,
      groupId: 'nd_size',
      name,
    }))
    const written = item({ name: 'Кола', option_list: options, 'options.en_US': 'Small; ; Large' })
    for (const bytes of [
      writeFillCsv({ ...list, items: [written] }, WORDS),
      writeFillJson({ ...list, items: [written] }, WORDS),
    ]) {
      const table = await tableOf(bytes)
      const at = table.headings.findIndex((heading) => heading.includes('options_now'))
      expect(table.rows[0]?.[at]).toBe('Малка; Средна, 0,5 л; Голяма')
      // Read back beside the row, as it was printed: whether the options are still those.
      expect(optionsNowOf(table)(0)).toBe('Малка; Средна, 0,5 л; Голяма')
      // What is only read is no cell of the row.
      expect(rowsOf(table)).toEqual([
        {
          code: 'nd_one',
          section: 'Несортирани',
          name: 'Кола',
          'options.en_US': 'Small; ; Large',
        },
      ])
      expect(readNames(rowsOf(table)[0]?.['options.en_US'])).toEqual(['Small', '', 'Large'])
    }
  })

  it('a list without the column of the options says nothing of them, an empty cell of it does', async () => {
    const plain = await tableOf(utf8('name,options.en_US\r\nКола,Small\r\n'))
    expect(optionsNowOf(plain)(0)).toBeUndefined()
    const empty = await tableOf(utf8('name,x [options_now],y [options.en_US]\r\nКола,,Small\r\n'))
    expect(optionsNowOf(empty)(0)).toBe('')
    // The mark the writer put before what Excel would run comes off here too.
    const marked = await tableOf(utf8("name,x [options_now]\r\nКола,'+1; +2\r\n"))
    expect(optionsNowOf(marked)(0)).toBe('+1; +2')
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
    const wide = (count: number) => Array.from({ length: count }, (_, at) => `c${at}`)
    const csv = (count: number) => utf8(`${wide(count).join(';')}\n${wide(count).join(';')}\n`)
    const json = (count: number) => {
      const items = [Object.fromEntries(wide(count).map((key) => [key, 'a']))]
      return utf8(JSON.stringify({ format: 'restro-fill', version: 1, items }))
    }
    for (const list of [csv, json]) {
      expect(await reason(list(FILL_LIMITS.columns))).toBe('read')
      expect(await reason(list(FILL_LIMITS.columns + 1))).toBe('too_many_columns')
    }
    // Columns with nothing in them are none, however many a spreadsheet kept.
    expect(await reason(utf8(`name;portion${';'.repeat(500)}\na;b${';'.repeat(500)}\n`))).toBe(
      'read',
    )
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
