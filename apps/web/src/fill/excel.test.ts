// Excel lists, read from real .xlsx bytes the test makes itself (D208). Everything is made up (D190).
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import {
  ABOUT,
  type Cell,
  DASHED,
  DATE,
  EURO,
  GRAMS,
  ML,
  num,
  OWN_PERCENT,
  PERCENT,
  SECTIONS,
  SIGN,
  sheetXml,
  text,
  workbook,
  workbookFiles,
  zip,
} from './excel-test-data'
import type { FillTable } from './file'
import { readFillList } from './read'
import { FILL_LIMITS } from './rows'

async function tableOf(bytes: Uint8Array): Promise<FillTable> {
  const read = await readFillList(bytes)
  if (!read.ok) throw new Error(read.reason)
  if (read.items === undefined) throw new Error('no items')
  return read.items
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

  it('takes the sheet of the other list beside the first, in either order, and no other', async () => {
    const items = [HEADINGS, [text('Сок'), text('1 л')]]
    const sections = [
      [text('Секция'), text('Секция EN')],
      [text('Напитки'), text('Drinks')],
    ]
    const both = {
      ok: true,
      items: { headings: ['Име', 'Порция'], rows: [['Сок', '1 л']] },
      sections: { headings: ['Секция', 'Секция EN'], rows: [['Напитки', 'Drinks']] },
    }
    expect(await readFillList(workbook(items, sections))).toEqual(both)
    expect(await readFillList(workbook(sections, [], items, items))).toEqual(both)
    const { sections: _, ...alone } = both
    expect(await readFillList(workbook(items, items))).toEqual(alone)
    expect(await readFillList(workbook(items, [[text('Бележки')], [text('x')]]))).toEqual(alone)
  })

  it('holds each sheet to the limit on its own, a section taking no room from the items', async () => {
    const rows = (count: number) => Array.from({ length: count }, () => [text('a'), text('b')])
    const sections = (count: number) => [[text('Section'), text('Section name EN')], ...rows(count)]
    const most = FILL_LIMITS.rows
    expect(await reason(workbook([HEADINGS, ...rows(most)], sections(3)))).toBe('read')
    expect(await reason(workbook([HEADINGS, ...rows(most + 1)], sections(1)))).toBe('too_many_rows')
    expect(await reason(workbook([HEADINGS, ...rows(1)], sections(most + 1)))).toBe('too_many_rows')
  })

  it('writes a percent as it is shown, 0.048 as 4.8%, and not a sign that is only text', async () => {
    expect(
      await shownAs(num('0.048', PERCENT), num('4.8000000000000001E-2', OWN_PERCENT), num(5, SIGN)),
    ).toEqual(['4.8%', '4.8%', '5%'])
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
