// What a person's own headings are taken to mean, and which rows are then given (D208).
import { describe, expect, it } from 'vitest'

import { rowsOfTable, suggestColumns } from './columns'

const LANGUAGES = ['bg_BG', 'en_US'] as const
const ON = { pictures: true }

describe('the suggested meaning of a column', () => {
  const suggest = (...headings: string[]) => suggestColumns(headings, LANGUAGES, ON)

  it('is our key, in brackets or alone, whatever the label says', () => {
    expect(
      suggest('Каквото и да е [code]', 'Price', 'section', 'alt.en_US', 'picture_now'),
    ).toEqual(['code', 'price', 'section', 'alt.en_US', null])
  })

  it('comes from the words, in either language', () => {
    expect(suggest('Артикул', 'Снимка', 'Количество')).toEqual(['name', 'picture', 'portion'])
    expect(suggest('DRINK', 'Photo', 'Quantity:')).toEqual(['name', 'picture', 'portion'])
    expect(suggest('Бележка', '', 'Цена на едро')).toEqual([null, null, null])
  })

  it('knows the section, the price and the alternative text, and no code of a person’s own', () => {
    expect(suggest('Секция', 'Цена', 'Код')).toEqual(['section', 'price', null])
    expect(suggest('Category', 'Категория')).toEqual(['section', 'ask'])
    expect(suggest('Alt text', 'Alternative text EN')).toEqual(['alt.bg_BG', 'alt.en_US'])
    expect(suggest('Алтернативен текст', 'Alt text')).toEqual(['alt.bg_BG', 'ask'])
  })

  it('offers nothing about pictures when they are switched off', () => {
    const headings = ['Снимка', 'Alt text', 'x [picture]', 'alt.en_US', 'Описание']
    expect(suggestColumns(headings, LANGUAGES, { pictures: false })).toEqual([
      null,
      null,
      null,
      null,
      'description.bg_BG',
    ])
  })

  it('takes a description’s language from its heading, else the main one', () => {
    expect(suggest('Описание (EN)', 'Описание')).toEqual(['description.en_US', 'description.bg_BG'])
    expect(suggest('Description', 'Описание, български')).toEqual(['ask', 'description.bg_BG'])
    expect(suggestColumns(['Описание', 'Описание'], ['en_US'], ON)).toEqual([
      'description.en_US',
      'ask',
    ])
  })

  it('offers no language the venue has not switched on', () => {
    expect(suggestColumns(['x [description.en_US]', 'Description EN'], ['bg_BG'], ON)).toEqual([
      null,
      null,
    ])
  })

  it('gives one field one column: a second waits', () => {
    expect(suggest('Име', 'name', 'Порция', 'Portion')).toEqual(['name', 'ask', 'portion', 'ask'])
  })
})

describe('the rows of a table', () => {
  it('are only those with something to fill in, and only the cells with a meaning', () => {
    expect(
      rowsOfTable(
        {
          headings: ['a', 'b', 'c', 'd'],
          rows: [
            ['Напитки', '', '', 'бележка'],
            ['Мохито', '300 ml', 'x', 'бележка'],
            ['Сок', ' ', '', ''],
            ['', '', 'снимка.jpg', ''],
          ],
        },
        ['name', 'portion', 'picture', 'ask'],
      ),
    ).toEqual([{ name: 'Мохито', portion: '300 ml', picture: 'x' }, { picture: 'снимка.jpg' }])
  })
})
