// What a person's own headings are taken to mean, and which rows are then given (D208).
import { describe, expect, it } from 'vitest'

import {
  guessColumn,
  headingAt,
  holdsOwnPrices,
  holdsPrices,
  listOf,
  nameInHeading,
  offerOf,
  rowsOfTable,
  suggestColumns,
} from './columns'
import type { FillCandidate } from './match'
import type { FillAttribute } from './rows'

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

const REGION = `attr_${'r'.repeat(24)}` as const
const OTHER = `attr_${'o'.repeat(24)}` as const
const ATTRIBUTES: readonly FillAttribute[] = [
  { key: REGION, label: { bg_BG: 'Регион', en_US: 'Region' }, guestsSee: true },
]

describe('a column of one of the venue’s attributes (#1448)', () => {
  const suggest = (...headings: string[]) =>
    suggestColumns(headings, LANGUAGES, 'items', undefined, ATTRIBUTES)

  it('is known by its name in any language, and is in the language it is called that in', () => {
    expect(suggest('Регион', 'REGION')).toEqual([`${REGION}.bg_BG`, `${REGION}.en_US`])
  })

  it('is in the language the heading names, whatever language the name is in', () => {
    expect(suggest('Регион EN', 'Region (BG)')).toEqual([`${REGION}.en_US`, `${REGION}.bg_BG`])
    expect(suggest('Регион, английски')).toEqual([`${REGION}.en_US`])
  })

  it('is known by the key Restro wrote, never by the key of another venue', () => {
    expect(suggest(`Каквото и да е [${REGION}.en_US]`, `Сорт [${OTHER}.bg_BG]`)).toEqual([
      `${REGION}.en_US`,
      null,
    ])
  })

  it('takes nothing for a second column of the same language: it waits', () => {
    expect(suggest('Регион', 'Регион BG')).toEqual([`${REGION}.bg_BG`, 'ask'])
  })

  it('is not suggested for a column of prices', () => {
    const suggested = suggestColumns(
      ['Регион'],
      LANGUAGES,
      'items',
      undefined,
      ATTRIBUTES,
      () => true,
    )
    expect(suggested).toEqual([null])
  })
})

describe('what a column offers (#1448)', () => {
  const offer = (heading: string, cells: readonly string[] = ['x', 'y']) =>
    offerOf(heading, undefined, holdsPrices(heading, cells), ATTRIBUTES)

  it('a new attribute where the heading says nothing Restro knows', () => {
    for (const heading of ['Сорт', 'Grape', 'Година', 'Доставчик', 'Supplier', '']) {
      expect(offer(heading), heading).toBe('new')
    }
  })

  it('a name the venue has stays one of its own, whatever the cells look like', () => {
    // Another one may still be made under another name; of this name the page and the server refuse.
    expect(offerOf('Region EN', 'code', false, ATTRIBUTES)).toBe('new')
    expect(offer(`Каквото и да е [${REGION}.en_US]`)).toBe('existing')
  })

  it.each([
    'Цена',
    'Цена EN',
    'Ед. цена',
    'ПЦД',
    'Price',
    'Price EUR',
    'Unit price',
    'лв.',
    'Бутилка, лв',
    '€',
    'Чаша (€)',
    'Евро',
    // Latin letters in a Bulgarian word, and the other way round.
    'Цeнa',
    'Рriсе',
  ])('nothing new for prices by their heading: %s', (heading) => {
    expect(offer(heading)).toBe('price')
  })

  it('nothing new for prices under a heading that says nothing of them', () => {
    expect(offer('Бутилка', ['45,00 лв.', '€ 12', '', 'по заявка'])).toBe('price')
    expect(offer('Бутилка', ['по заявка', 'няма', '€ 12'])).toBe('new')
    expect(offer('Бутилка', ['', ''])).toBe('new')
  })

  it.each([
    'Код',
    'Code',
    'Код на артикула',
    'Баркод',
    'SKU',
    'Артикулен №',
    'Item no.',
    'Име в касата',
    'POS name',
    'Ново име [code]',
  ])('nothing new for a code and the name the POS has: %s', (heading) => {
    expect(offer(heading)).toBe('none')
  })

  it('a crate, a number and a word with "code" in it are no codes', () => {
    for (const heading of ['Бройки в каса', 'Номер на чаша', 'Кодирано', 'Item type']) {
      expect(offer(heading), heading).toBe('new')
    }
  })

  it('nothing new for cells that are codes, or names of items, of this very menu', () => {
    expect(offerOf('Номенклатура', 'code', false, ATTRIBUTES)).toBe('none')
    expect(offerOf('Номенклатура', 'name', false, ATTRIBUTES)).toBe('none')
  })

  it('the columns that fill in something keep what they offered', () => {
    for (const heading of ['Порция', 'Описание EN', 'Allergens']) {
      expect(offer(heading), heading).toBe('existing')
    }
  })

  it('bare numbers are prices when they are what the items cost', () => {
    const costs = (...prices: (string | undefined)[]) => {
      return (row: number) => prices[row]
    }
    expect(holdsOwnPrices(['4,50', '7.00', ''], costs('4,50 €', '7,00 €', '9,00 €'))).toBe(true)
    // Another number of an item says nothing of its price.
    expect(holdsOwnPrices(['2019', '2021'], costs('4,50 €', '7,00 €'))).toBe(false)
    // One or two whole numbers are the same by chance, three are not.
    expect(holdsOwnPrices(['6', '12'], costs('6,00 €', '12,00 €'))).toBe(false)
    expect(holdsOwnPrices(['6', '12', '7'], costs('6,00 €', '12,00 €', '7,00 €'))).toBe(true)
    expect(holdsOwnPrices(['6,00'], costs(undefined))).toBe(false)
  })
})

describe('the name in a heading', () => {
  it.each([
    ['Сорт EN', 'Сорт'],
    ['Сорт (английски)', 'Сорт'],
    ['EN: Grape', 'Grape'],
    ['Grape, English', 'Grape'],
    ['  Сорт  ', 'Сорт'],
    [`Сорт [${OTHER}.bg_BG]`, 'Сорт'],
    // A word that only ends or starts as a language does is left whole.
    ['Garden', 'Garden'],
    ['EN', 'EN'],
  ])('%s is %s', (heading, name) => {
    expect(nameInHeading(heading)).toBe(name)
  })

  it('of a column of a JSON list is the name the file gives its attribute', () => {
    const table = { headings: [`${OTHER}.en_US`, 'name'], rows: [], named: { [OTHER]: 'Сорт' } }
    expect(headingAt(table, 0)).toBe('Сорт, EN')
    expect(headingAt(table, 1)).toBe('name')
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
