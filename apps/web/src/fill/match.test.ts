import { describe, expect, it } from 'vitest'

import { type FillCandidate, matchRow, rowsOnOneItem } from './match'

const item = (
  id: string,
  names: readonly string[],
  sections: readonly string[] = [],
  price?: string,
): FillCandidate => ({ id, names, sections, price })

const LEMONADE = item('nd_lemonade', ['Лимонада', 'Lemonade'], ['Напитки', 'Drinks'], '5,00 €')
const SOUP = item('nd_soup', ['Супа'], ['Храна'], '6,00 €')
const CAKE = item('nd_cake', ['Торта'], [], '7,00 €')
const MENU = [LEMONADE, SOUP, CAKE]

const suggested = (id: string, reason: string) => ({ kind: 'suggested', itemId: id, reason })
const leftOut = (reason: string) => ({ kind: 'left_out', reason })

describe('a row whose code is on the menu', () => {
  it('is matched when the name beside it is one of the item’s names, in any language', () => {
    for (const name of ['Лимонада', 'Lemonade', ' лимо нада ', 'LEMONADE']) {
      expect(matchRow({ code: 'nd_lemonade', name }, MENU)).toEqual({
        kind: 'matched',
        itemId: 'nd_lemonade',
      })
    }
  })

  it('is matched when the name cell is empty, and with spaces around the code', () => {
    expect(matchRow({ code: ' nd_soup ' }, MENU)).toEqual({ kind: 'matched', itemId: 'nd_soup' })
  })

  it('reads the two Unicode forms of one name as the same name', () => {
    const tea = item('nd_tea', ['Чай'.normalize('NFC')])
    expect(matchRow({ code: 'nd_tea', name: 'Чай'.normalize('NFD') }, [tea]).kind).toBe('matched')
  })

  it('is matched whatever the section and the price say: they are for reading', () => {
    const row = { code: 'nd_soup', name: 'Супа', section: 'Друга', price: '99,00 €' }
    expect(matchRow(row, MENU).kind).toBe('matched')
  })

  it('is only a suggestion when the name is another: one column was sorted alone in Excel', () => {
    // The codes moved up by one; the names, and the texts beside them, stayed.
    const names = ['Лимонада', 'Супа', 'Торта']
    const codes = ['nd_soup', 'nd_cake', 'nd_lemonade']
    expect(names.map((name, at) => matchRow({ code: codes[at] ?? '', name }, MENU))).toEqual([
      suggested('nd_soup', 'name_differs'),
      suggested('nd_cake', 'name_differs'),
      suggested('nd_lemonade', 'name_differs'),
    ])
  })
})

describe('a row without a code this menu has', () => {
  it('is a suggestion when its name fits one item: the list is from before a reset', () => {
    const row = { code: 'nd_before_the_reset', name: 'супа', section: 'храна', price: '6,00 €' }
    expect(matchRow(row, MENU)).toEqual(suggested('nd_soup', 'no_known_code'))
    expect(matchRow({ name: 'Lemonade' }, MENU)).toEqual(suggested('nd_lemonade', 'no_known_code'))
  })

  it('tells two items with one name apart by section, or by price', () => {
    const small = item('nd_small', ['Вино'], ['Чаши'], '4,00 €')
    const large = item('nd_large', ['Вино'], ['Бутилки', 'Bottles'], '30,00 €')
    const menu = [small, large]
    expect(matchRow({ name: 'Вино' }, menu)).toEqual(leftOut('several_matches'))
    expect(matchRow({ name: 'Вино', section: 'bottles' }, menu)).toEqual(
      suggested('nd_large', 'no_known_code'),
    )
    // The price is compared as the list prints it, whatever kind of space stands in it.
    expect(matchRow({ name: 'Вино', price: '4,00\u00a0€' }, menu)).toEqual(
      suggested('nd_small', 'no_known_code'),
    )
    expect(matchRow({ name: 'Вино', price: '4.00 €' }, menu)).toEqual(leftOut('several_matches'))
  })

  it('narrows to an item in no section by a section cell that no section is called', () => {
    // The list writes „Несортирани“ there, in either interface language.
    const menu = [item('nd_placed', ['Сок'], ['Напитки']), item('nd_loose', ['Сок'])]
    expect(matchRow({ name: 'Сок', section: 'Несортирани' }, menu)).toEqual(
      suggested('nd_loose', 'no_known_code'),
    )
    expect(matchRow({ name: 'Сок', section: 'Напитки' }, menu)).toEqual(
      suggested('nd_placed', 'no_known_code'),
    )
  })

  it('is left out when no item is called that, and never matched to a near name', () => {
    for (const name of ['Супа топчета', 'Суп', 'Лимонадa']) {
      expect(matchRow({ name }, MENU), name).toEqual(leftOut('no_match'))
    }
  })

  it('is left out when its one namesake sits in another section or has another price', () => {
    expect(matchRow({ name: 'Супа', section: 'Напитки' }, MENU)).toEqual(leftOut('no_match'))
    expect(matchRow({ name: 'Супа', price: '9,00 €' }, MENU)).toEqual(leftOut('no_match'))
  })

  it('is left out when it has no name either', () => {
    expect(matchRow({ code: 'nd_other', 'description.bg_BG': 'Текст' }, MENU)).toEqual(
      leftOut('no_name'),
    )
    expect(matchRow({}, MENU)).toEqual(leftOut('no_name'))
  })
})

describe('the rows that landed on one item', () => {
  it('are found over the whole list, by their places in it', () => {
    expect(rowsOnOneItem(['nd_a', 'nd_b', null, 'nd_a', null, 'nd_c', 'nd_b', 'nd_a'])).toEqual([
      [0, 3, 7],
      [1, 6],
    ])
    expect(rowsOnOneItem(['nd_a', null, null, 'nd_b'])).toEqual([])
  })
})
