// What a person's own headings are taken to mean, and which rows are then given (D208).
import { describe, expect, it } from 'vitest'

import { guessColumn, listOf, rowsOfTable, suggestColumns } from './columns'
import type { FillCandidate } from './match'

const LANGUAGES = ['bg_BG', 'en_US'] as const

describe('the suggested meaning of a column', () => {
  const suggest = (...headings: string[]) => suggestColumns(headings, LANGUAGES)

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

  it('takes a description’s language from its heading, else the main one', () => {
    expect(suggest('Описание (EN)', 'Описание')).toEqual(['description.en_US', 'description.bg_BG'])
    expect(suggest('Description', 'Описание, български')).toEqual(['ask', 'description.bg_BG'])
    expect(suggestColumns(['Описание', 'Описание'], ['en_US'])).toEqual([
      'description.en_US',
      'ask',
    ])
  })

  it('offers no language the venue has not switched on', () => {
    expect(suggestColumns(['x [description.en_US]', 'Description EN'], ['bg_BG'])).toEqual([
      null,
      null,
    ])
  })

  it('gives one field one column: a second waits', () => {
    expect(suggest('Име', 'name', 'Порция', 'Portion')).toEqual(['name', 'ask', 'portion', 'ask'])
  })
})

describe('the new kinds, under a person’s own headings', () => {
  const suggest = (...headings: string[]) => suggestColumns(headings, LANGUAGES)

  it('a name with a language is the name on the menu, and without one finds the item', () => {
    expect(suggest('Напитка', 'Име на английски', 'Name (BG)', 'Алкохол, %')).toEqual([
      'name',
      'menu_name.en_US',
      'menu_name.bg_BG',
      'abv',
    ])
    expect(suggest('Name on the menu', 'ABV', 'Alcohol %')).toEqual([
      'menu_name.bg_BG',
      'abv',
      'ask',
    ])
    // The venue has no German: the heading is understood, and there is nothing to put it in.
    expect(suggestColumns(['Name DE'], LANGUAGES, 'items', () => 'name')).toEqual([null])
  })

  it('a section in a list of items only finds the item, whatever language it names', () => {
    expect(suggest('Name', 'Section EN', 'Секция')).toEqual(['name', 'section', 'ask'])
  })

  it('in a list of sections its name is filled in, by language', () => {
    expect(
      suggestColumns(
        ['Секция', 'Секция EN', 'Име на секцията, български', 'Порция'],
        LANGUAGES,
        'sections',
      ),
    ).toEqual(['section', 'section_name.en_US', 'section_name.bg_BG', null])
  })
})

describe('which list a table is', () => {
  it('is about sections when it names nothing of an item', () => {
    expect(listOf(['Section', 'Section name EN'])).toBe('sections')
    expect(listOf(['x [code]', 'x [section]', 'x [section_name.en_US]'])).toBe('sections')
    expect(listOf(['Категория', 'Бележка'])).toBe('sections')
  })

  it('is about items when one column is an item’s, and says nothing when none is known', () => {
    expect(listOf(['Секция', 'Име', 'Секция EN'])).toBe('items')
    expect(listOf(['x [code]', 'x [section]', 'x [name]'])).toBe('items')
    expect(listOf(['Бележка', ''])).toBeUndefined()
  })
})

describe('a guess from the cells', () => {
  const candidates: FillCandidate[] = [
    { id: 'nd_a', names: ['Лимонада', 'Lemonade'], sections: ['Напитки'], price: '5,00 €' },
    { id: 'nd_b', names: ['Торта'], sections: ['Кухня'], price: '7,00 €' },
  ]
  const guess = (...cells: string[]) => guessColumn(cells, 'items', candidates)

  it('knows what is on the menu, and what only looks one way', () => {
    expect(guess('nd_a', '', 'nd_b')).toBe('code')
    expect(guess('лимонада', 'ТОРТА', 'Нещо ново')).toBe('name')
    expect(guess('Напитки', 'Напитки')).toBe('section')
    expect(guess('5,00 €', '7,00 €')).toBe('price')
    expect(guess('a.jpg', 'B.PNG')).toBe('picture')
    expect(guess('330 ml', '0,5 л')).toBe('portion')
    expect(guess('4,8%', '40 %')).toBe('abv')
    expect(
      guessColumn(['drinks', 'Кухня'], 'sections', [
        { ...candidates[0], names: ['Кухня'] } as FillCandidate,
      ]),
    ).toBe('section')
  })

  it('leaves anything else unused: a bare number, a tax, a text', () => {
    for (const cells of [['5', '40'], ['20%', '20%'], ['Свежа', 'Сладка'], ['', ' '], []]) {
      expect(guess(...cells)).toBeUndefined()
    }
  })

  it('comes after the headings, and takes no field one of them has', () => {
    const suggest = (headings: string[], key: 'name' | 'portion') =>
      suggestColumns(headings, LANGUAGES, 'items', () => key)
    expect(suggest(['Нещо', 'Порция'], 'name')).toEqual(['name', 'portion'])
    expect(suggest(['Нещо', 'Порция'], 'portion')).toEqual([null, 'portion'])
    expect(suggest(['Едно', 'Друго'], 'name')).toEqual(['name', null])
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
