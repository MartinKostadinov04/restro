// The workbook Restro writes, on its real bytes, read back by the upload (D220). All made up (D190).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FillListName } from '@restro/core'
import { describe, expect, it, vi } from 'vitest'
import writeXlsxFile from 'write-excel-file/universal'

import { rowsOfTable, suggestColumns } from './columns'
import { FILL_COLUMNS, type FillTable } from './file'
import { tidyName } from './options'
import { readFillList } from './read'
import type { FillList, FillListItem } from './rows'
import { readLabels } from './words'
import { writeFillJson } from './write'
import { type ExcelWords, writeFillExcel } from './write-excel'
import { xmlText } from './xml-text'

// The library itself, with what it is given kept for a test to look at.
vi.mock('write-excel-file/universal', async (original) => {
  const library = await original<typeof import('write-excel-file/universal')>()
  return { default: vi.fn(library.default) }
})

const LANGUAGES = ['bg_BG', 'en_US'] as const

const WORDS: ExcelWords = {
  headings: Object.fromEntries(
    FILL_COLUMNS.map((key) => [key, `Колона "${key}"`]),
  ) as ExcelWords['headings'],
  unsorted: 'Несортирани',
  yes: 'да',
  no: 'не',
  staffOnly: 'Вижда го само персоналът',
  sheets: { items: 'Артикули', sections: 'Секции', help: 'Как се попълва' },
  help: ['Първи ред.', 'Втори ред.'],
}

const item = (over: Partial<FillListItem>): FillListItem => ({
  code: 'nd_one',
  picture_now: false,
  names: [],
  sections: [],
  ...over,
})

const listWith = (...items: FillListItem[]): FillList => ({
  languages: [...LANGUAGES],
  attributes: [],
  tags: [],
  items,
  sections: [
    {
      code: 'nd_s',
      section: 'Напитки',
      names: ['Напитки'],
      'section_name.bg_BG': 'Напитки',
      'section_name.en_US': 'Drinks',
    },
  ],
})

async function read(list: FillList) {
  const blob = await writeFillExcel(list, WORDS)
  const answer = await readFillList(new Uint8Array(await blob.arrayBuffer()))
  if (!answer.ok || !answer.items || !answer.sections) throw new Error('not read')
  return { items: answer.items, sections: answer.sections }
}

const rowsOf = (table: FillTable, list: FillListName = 'items') =>
  rowsOfTable(table, suggestColumns(table.headings, LANGUAGES, list))

/** What a spreadsheet could take for something else, or hold otherwise than it was given. */
const AWKWARD = [
  '007',
  '1234567890123456789',
  '1/2',
  '01.02',
  '5.1',
  'TRUE',
  '40%',
  '1e5',
  '0,5 L',
  '12,00',
  '=1+1',
  '+359 888',
  '-5',
  '@x',
  "'=2",
  'два\nреда',
  'а'.repeat(330),
  'a_x0041_b',
  '_x0041__x0042_',
  '_x005F_',
  '<a & "b">',
]

describe('a workbook written and read back', () => {
  it('gives every cell back as it was, and the sections of the second sheet', async () => {
    const list = listWith(
      ...AWKWARD.map((text, at) =>
        item({
          code: `nd_${at}`,
          section: 'Напитки',
          name: text,
          pos_name: text,
          price: '4,50 €',
          'menu_name.bg_BG': text,
          'description.en_US': text,
          portion: '500 ml',
          abv: '4,8',
          picture_now: true,
        }),
      ),
    )
    const { items, sections } = await read(list)
    expect(rowsOf(items)).toEqual(
      AWKWARD.map((text, at) => ({
        code: `nd_${at}`,
        section: 'Напитки',
        name: text,
        price: '4,50 €',
        'menu_name.bg_BG': text,
        // A number in the workbook, so Excel shows it with the computer's own decimal mark.
        abv: '4.8',
        'description.en_US': text,
        portion: '500 ml',
      })),
    )
    expect(rowsOf(sections, 'sections')).toEqual([
      {
        code: 'nd_s',
        section: 'Напитки',
        'section_name.bg_BG': 'Напитки',
        'section_name.en_US': 'Drinks',
      },
    ])
  })

  it('leaves out of a cell what no workbook can hold, and nothing else', async () => {
    const bad = 'a\u0001b\u000Bc\uD800d\uFFFEe\uFFFFfg'
    expect(xmlText(bad)).toBe('abcdefg')
    // What XML holds stays, the sign of a broken letter too: taking it out is a change.
    const held = 'a\tb\nc 😀 b\uFFFDc \u007F\u009F'
    expect(xmlText(held)).toBe(held)
    const kept = await read(listWith(item({ 'description.en_US': held })))
    expect(rowsOf(kept.items)).toMatchObject([{ 'description.en_US': held }])
    const { items } = await read(listWith(item({ 'description.en_US': bad })))
    expect(rowsOf(items)).toMatchObject([{ 'description.en_US': 'abcdefg' }])
  })

  it('leaves a text longer than a cell of Excel holds empty, which changes nothing', async () => {
    const { items } = await read(
      listWith(item({ 'description.en_US': 'a'.repeat(32_768), portion: '1 l' })),
    )
    expect(rowsOf(items)).toEqual([{ code: 'nd_one', section: 'Несортирани', portion: '1 l' }])
  })

  it('matches a name that lost such a character: an option’s and a tag’s', () => {
    expect(tidyName('Го\u0001ляма')).toBe('Голяма')
    const tag = { id: 'tg_1', name: 'До\u0001машно', names: ['До\u0001машно'], archived: false }
    expect(readLabels('Домашно', [tag], { dietary: [], tags: ['tg_1'] })).toMatchObject({
      tags: [{ id: 'tg_1' }],
      made: [],
    })
  })
})

describe('the three sheets', () => {
  it('are greyed where a column only finds the item, and end with how to fill it in', async () => {
    await writeFillExcel(listWith(item({ name: 'Айрян', 'menu_name.bg_BG': 'Айрян' })), WORDS)
    const sheets = vi.mocked(writeXlsxFile).mock.lastCall?.[0] as unknown as {
      sheet: string
      data: { value: unknown; backgroundColor?: string }[][]
    }[]
    expect(sheets.map(({ sheet }) => sheet)).toEqual(['Артикули', 'Секции', 'Как се попълва'])
    const [items, , help] = sheets
    const [heading = [], row = []] = items?.data ?? []
    const greys = (cells: typeof row) =>
      heading.flatMap((title, at) =>
        cells[at]?.backgroundColor ? [/\[(.+)\]$/.exec(String(title.value))?.[1]] : [],
      )
    const finding = ['code', 'section', 'name', 'price', 'options_now', 'picture_now']
    expect(greys(row).sort()).toEqual([...finding].sort())
    expect(greys(heading)).toEqual(greys(row))
    expect(help?.data.map(([line]) => line?.value)).toEqual(WORDS.help)
  })
})

describe('a workbook at a venue whose main language is English', () => {
  it('holds the alcohol % as a number there too', async () => {
    await writeFillExcel(listWith(item({ abv: '4.8' })), WORDS)
    const sheets = vi.mocked(writeXlsxFile).mock.lastCall?.[0] as unknown as {
      data: { value: unknown; type?: unknown }[][]
    }[]
    const [heading = [], row = []] = sheets[0]?.data ?? []
    const at = heading.findIndex((title) => String(title.value).endsWith('[abv]'))
    expect(row[at]).toMatchObject({ value: 4.8, type: Number })
  })
})

describe('an attribute only staff see', () => {
  const SUPPLIER = `attr_${'s'.repeat(24)}` as const
  const list: FillList = {
    ...listWith(item({ [`${SUPPLIER}.bg_BG`]: 'Изба' })),
    attributes: [{ key: SUPPLIER, label: { bg_BG: 'Доставчик' }, guestsSee: false }],
  }

  it('says so after its key, and its column is still known', async () => {
    const { items } = await read(list)
    const sheets = vi.mocked(writeXlsxFile).mock.lastCall?.[0] as unknown as {
      data: { value: string }[][]
    }[]
    const titles = (sheets[0]?.data[0] ?? []).map(({ value }) => value)
    expect(titles).toContain(` [${SUPPLIER}.bg_BG] · ${WORDS.staffOnly}`)
    const meanings = suggestColumns(items.headings, LANGUAGES, 'items', undefined, list.attributes)
    expect(rowsOfTable(items, meanings)).toMatchObject([{ [`${SUPPLIER}.bg_BG`]: 'Изба' }])
  })
})

describe('the rows one file may hold', () => {
  const grid = (items: number, sections: number) => {
    const list = listWith(...Array.from({ length: items }, (_, at) => item({ code: `nd_${at}` })))
    return {
      ...list,
      sections: Array.from({ length: sections }, (_, at) => ({
        code: `nd_s${at}`,
        section: 'Напитки',
        names: ['Напитки'],
      })),
    }
  }
  const answer = async (items: number, sections: number) =>
    readFillList(writeFillJson(grid(items, sections), { ...WORDS, guide: '' }))

  it('are counted for the items alone, the sections having as many of their own', async () => {
    expect(await answer(2000, 30)).toMatchObject({ ok: true })
    expect(await answer(2001, 1)).toEqual({ ok: false, reason: 'too_many_rows' })
    expect(await answer(1, 2001)).toEqual({ ok: false, reason: 'too_many_rows' })
  })
})

describe('the library that writes a workbook stays out of the page until somebody downloads', () => {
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

  it('only write-excel.ts names it', () => {
    expect(having(/['"]write-excel-file/)).toEqual(['apps/web/src/fill/write-excel.ts'])
  })

  it('is in the worker alone, which is started on the click', () => {
    const reaching = /(?:from |import\()['"](?:\.|@\/fill|(?:\.\.\/)+fill)\/write-excel['"]/
    const runs = having(reaching).filter((file) =>
      /^import \{[^}]*writeFillExcel/m.test(readFileSync(join(ROOT, file), 'utf8')),
    )
    expect(runs).toEqual(['apps/web/src/fill/write-excel.worker.ts'])
    const starts = readFileSync(join(ROOT, 'apps/web/src/fill/excel-file.ts'), 'utf8')
    expect(starts).toContain("new Worker(new URL('./write-excel.worker.ts', import.meta.url)")
    // Nothing else of the writer comes with its types.
    expect(starts).toContain("import type { ExcelWords } from './write-excel'")
  })
})
