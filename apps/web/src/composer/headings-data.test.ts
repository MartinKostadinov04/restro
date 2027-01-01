import type { Locale, LocalizedText, MenuDocument, NodeId, ResolvedMenu } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { buildHeadingRows, translatableLanguages, untranslatedLanguages } from './headings-data'

const id = (letter: string) => `nd_${letter.repeat(22)}` as NodeId
const LOCALES = ['bg_BG', 'en_US', 'de_DE'] as const

/** A menu whose POS sends these groups: the item, the words, and the name guests get by now. */
function menu(
  ...groups: {
    group: NodeId
    item: NodeId
    pos?: LocalizedText
    own?: LocalizedText
  }[]
) {
  const doc = {
    menu: { venueId: 'vn_0123456789ABCDEFGHIJKL' },
    nodes: groups.map(({ group, item }) => ({
      ...{ id: group, parentId: item, type: 'modifier_group', status: 'active' },
    })),
    values: groups.flatMap(({ group, pos }) =>
      pos === undefined
        ? []
        : [
            {
              ...{ nodeId: group, fieldKey: 'name', layer: 'till', scope: 'master' },
              ...{ value: pos, valid: true },
            },
          ],
    ),
  } as unknown as MenuDocument
  const resolved = {
    modifierGroups: Object.fromEntries(
      groups.map(({ group, pos, own }) => [
        group,
        { fields: { name: { value: { ...pos, ...own } } } },
      ]),
    ),
  } as unknown as Pick<ResolvedMenu, 'modifierGroups'>
  return { doc, resolved }
}

const BREAD = { bg_BG: 'Избери си хляб' }

describe('buildHeadingRows', () => {
  it('lists a heading once, whatever number of items and menus has it', () => {
    const rows = buildHeadingRows(
      [
        menu(
          { group: id('a'), item: id('1'), pos: BREAD },
          { group: id('b'), item: id('2'), pos: BREAD },
        ),
        menu({ group: id('c'), item: id('3'), pos: BREAD }),
      ],
      [{ words: 'Избери си хляб', label: { en_US: 'Choose your bread' } }],
      new Set([id('1'), id('2'), id('3')]),
      LOCALES,
    )
    expect(rows).toEqual([
      {
        words: 'Избери си хляб',
        posText: BREAD,
        label: { en_US: 'Choose your bread' },
        open: ['en_US', 'de_DE'],
        lacking: ['en_US', 'de_DE'],
        guestsRead: { bg_BG: BREAD.bg_BG, en_US: BREAD.bg_BG, de_DE: BREAD.bg_BG },
      },
    ])
  })

  it('leaves out one the venue made itself, one on an item not listed, and one the POS gives in every language', () => {
    const rows = buildHeadingRows(
      [
        menu(
          { group: id('a'), item: id('1'), own: { bg_BG: 'Размер' } },
          { group: id('b'), item: id('2'), pos: BREAD },
          { group: id('c'), item: id('1'), pos: { bg_BG: 'Сос', en_US: 'Sauce', de_DE: 'Soße' } },
        ),
      ],
      [],
      new Set([id('1')]),
      LOCALES,
    )
    expect(rows).toEqual([])
  })

  it('lacks a language while one group of several has no name of its own in it', () => {
    const named = { group: id('a'), item: id('1'), pos: BREAD, own: { en_US: 'Your bread' } }
    const listed = new Set([id('1'), id('2')])
    const [own] = buildHeadingRows([menu(named)], [], listed, LOCALES)
    expect(own?.lacking).toEqual(['de_DE'])
    const [both] = buildHeadingRows(
      [menu(named, { group: id('b'), item: id('2'), pos: BREAD })],
      [],
      listed,
      LOCALES,
    )
    expect(both?.lacking).toEqual(['en_US', 'de_DE'])
  })

  it('says what guests read without a translation: a name given by hand, before the POS’s words', () => {
    const byHand = { group: id('a'), item: id('1'), pos: BREAD, own: { bg_BG: 'Хлебче' } }
    const asSent = { group: id('b'), item: id('2'), pos: BREAD }
    const listed = new Set([id('1'), id('2')])
    const read = (...groups: (typeof byHand | typeof asSent)[]) =>
      buildHeadingRows([menu(...groups)], [], listed, LOCALES)[0]?.guestsRead.en_US
    expect(read(byHand)).toBe('Хлебче')
    expect([read(byHand, asSent), read(asSent, byHand)]).toEqual([BREAD.bg_BG, BREAD.bg_BG])
    // One with an English name of its own reads that, whatever is translated here.
    const inEnglish = { ...asSent, own: { en_US: 'Your bread' } }
    expect(read(inEnglish)).toBe('Your bread')
    expect([read(inEnglish, byHand), read(byHand, inEnglish)]).toEqual(['Хлебче', 'Хлебче'])
  })
})

describe('a common heading, which Restro translates itself (#1446)', () => {
  const SIZE = { bg_BG: 'Размер' }
  const rowsOf = (
    groups: Parameters<typeof menu>,
    label: LocalizedText = {},
    locales: readonly Locale[] = LOCALES,
  ) =>
    buildHeadingRows(
      [menu(...groups)],
      [{ words: 'Размер', label }],
      new Set([id('1'), id('2')]),
      locales,
    )
  const one = { group: id('a'), item: id('1'), pos: SIZE }

  it('is on the list with what guests read now, and lacks no language', () => {
    for (const words of ['Размер', 'размер:']) {
      const [row] = rowsOf([{ ...one, pos: { bg_BG: words } }])
      expect(row).toMatchObject({
        words,
        label: {},
        open: ['en_US', 'de_DE'],
        lacking: [],
        guestsRead: { bg_BG: words, en_US: 'Size', de_DE: 'Größe' },
      })
      expect(row && untranslatedLanguages(row, LOCALES)).toEqual([])
    }
  })

  it('says with the venue’s own translation what guests read without that', () => {
    const [row] = rowsOf([one], { en_US: 'How big?' })
    expect(row).toMatchObject({
      label: { en_US: 'How big?' },
      open: ['en_US', 'de_DE'],
      guestsRead: { bg_BG: 'Размер', en_US: 'Size', de_DE: 'Größe' },
    })
    expect(row && untranslatedLanguages(row, LOCALES)).toEqual([])
  })

  it('lacks a language while a group renamed by hand reads in another', () => {
    const renamed = { ...one, group: id('b'), item: id('2'), own: { bg_BG: 'Колко голяма' } }
    const [row] = rowsOf([one, renamed])
    expect(row?.lacking).toEqual(['en_US', 'de_DE'])
    expect(row?.guestsRead.en_US).toBe('Колко голяма')
  })
})

describe('the languages of a heading', () => {
  it('untranslated are the ones guests see and nobody gave a text in', () => {
    const row = { label: { en_US: 'Bread' }, lacking: ['en_US', 'de_DE'] as const }
    expect(untranslatedLanguages(row, LOCALES)).toEqual(['de_DE'])
    expect(untranslatedLanguages(row, ['bg_BG', 'en_US'])).toEqual([])
  })

  it('the person may write are the ones the POS leaves open, each by its permission', () => {
    const row = { open: ['bg_BG', 'de_DE'] as const }
    const may = (main: boolean, others: boolean) =>
      translatableLanguages(row, 'bg_BG', { main, others })
    expect(may(true, true)).toEqual(['bg_BG', 'de_DE'])
    expect(may(true, false)).toEqual(['bg_BG'])
    expect(may(false, true)).toEqual(['de_DE'])
    expect(may(false, false)).toEqual([])
  })
})
