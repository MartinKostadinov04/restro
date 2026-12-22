// The made-up menu, list and picture files of the approved sketch (D208) give its suggestions.
import { describe, expect, it } from 'vitest'

import { rowsOfTable, suggestColumns } from './columns'
import { type FillCandidate, matchRow } from './match'
import { suggestPictures } from './pictures'

const LANGUAGES = ['bg_BG', 'en_US'] as const
const ON = { pictures: true }

const MENU: FillCandidate[] = [
  ['mojito', 'Мохито', 'Mojito'],
  ['negroni', 'Негрони', 'Negroni'],
  ['old', 'Олд фешън', 'Old Fashioned'],
  ['gin', 'Джин тоник', 'Gin and tonic'],
  ['lemon', 'Домашна лимонада', 'Homemade lemonade'],
  ['esp', 'Еспресо', 'Espresso'],
  ['burger', 'Бургер с телешко', 'Beef burger'],
  ['fries', 'Пържени картофи', 'French fries'],
].map(([id = '', bg = '', en = '']) => ({ id, names: [bg, en], sections: [], price: undefined }))

const HEADINGS = ['Напитка', 'Описание', 'Описание 2', 'Колич.', 'Бележка']
const NAMES = ['Мохито', 'Негрони', 'Old Fashioned', 'Джин тоник', 'Лимонада', 'Еспресо', 'Бургер']

describe('the sketch', () => {
  it('suggests what its columns mean', () => {
    expect(suggestColumns(HEADINGS, LANGUAGES, ON)).toEqual([
      'name',
      'description.bg_BG',
      'ask',
      'portion',
      null,
    ])
  })

  it('suggests an item for every row, Old Fashioned by its English name', () => {
    const rows = rowsOfTable(
      { headings: HEADINGS, rows: NAMES.map((name) => [name, 'Текст', '', '300 ml', '']) },
      suggestColumns(HEADINGS, LANGUAGES, ON),
    )
    expect(rows.map((row) => matchRow(row, MENU))).toMatchObject(
      [
        ['mojito', 'no_known_code'],
        ['negroni', 'no_known_code'],
        ['old', 'no_known_code'],
        ['gin', 'no_known_code'],
        ['lemon', 'similar_name'],
        ['esp', 'no_known_code'],
        ['burger', 'similar_name'],
      ].map(([itemId, reason]) => ({ kind: 'suggested', itemId, reason })),
    )
  })

  it('suggests an item for each picture file but the camera’s', () => {
    const files = [
      'mojito.jpg',
      'negroni.jpg',
      'gin.jpg',
      'IMG_2041.jpg',
      'limonada.png',
      'burger.jpg',
    ]
    expect(suggestPictures(files, MENU).map((match) => match?.itemId ?? null)).toEqual([
      'mojito',
      'negroni',
      'gin',
      null,
      'lemon',
      'burger',
    ])
  })
})
