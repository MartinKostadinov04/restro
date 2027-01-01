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

  it('is matched whatever the section and the price say, when no other item has its name', () => {
    const row = { code: 'nd_soup', name: 'Супа', section: 'Напитки', price: '99,00 €' }
    expect(matchRow(row, MENU).kind).toBe('matched')
  })

  it('must also fit the section and the price when another item has its name', () => {
    const small = item('nd_small', ['Вино', 'Wine'], ['Чаши'], '4,00 €')
    const large = item('nd_large', ['Вино'], ['Бутилки'], '30,00 €')
    const loose = item('nd_loose', ['Вино'], [], '4,00 €')
    const menu = [small, large, loose]
    const matched = { kind: 'matched', itemId: 'nd_small' }
    const code = 'nd_small'
    for (const row of [
      { code, name: 'Вино', section: 'чаши', price: '4,00\u00a0€' },
      { code, name: 'Вино', section: 'Чаши' },
      // Only this item is called that.
      { code, name: 'Wine', section: 'Бутилки', price: '30,00 €' },
    ]) {
      expect(matchRow(row, menu), JSON.stringify(row)).toEqual(matched)
    }
    for (const row of [
      { code, name: 'Вино', section: 'Бутилки', price: '30,00 €' },
      { code, name: 'Вино', section: 'Бутилки' },
      { code, name: 'Вино', section: 'Чаши', price: '30,00 €' },
      // The word for "in no section": it is in one.
      { code, name: 'Вино', section: 'Несортирани' },
      // They fit another „Вино“ as well.
      { code, name: 'Вино', price: '4,00 €' },
      { code, name: 'Вино' },
    ]) {
      expect(matchRow(row, menu), JSON.stringify(row)).toEqual(suggested(code, 'namesake'))
    }
    expect(matchRow({ code: 'nd_loose', name: 'Вино', section: 'Unsorted' }, menu)).toEqual({
      kind: 'matched',
      itemId: 'nd_loose',
    })
  })

  it('is only a suggestion when nothing in the row tells two items apart', () => {
    const twins = ['nd_one', 'nd_two'].map((id) => item(id, ['Вода'], ['Чаши'], '2,00 €'))
    const row = { code: 'nd_one', name: 'Вода', section: 'Чаши', price: '2,00 €' }
    expect(matchRow(row, twins)).toEqual(suggested('nd_one', 'namesake'))
  })

  it('a section is certain by its code, though another has its name: nothing else tells them apart', () => {
    const twins = ['nd_one', 'nd_two'].map((id) => item(id, ['Вино']))
    const row = { code: 'nd_two', section: 'Вино' }
    expect(matchRow(row, twins, 'sections')).toEqual({ kind: 'matched', itemId: 'nd_two' })
    expect(matchRow({ ...row, section: 'Бира' }, twins, 'sections')).toEqual(
      suggested('nd_two', 'name_differs'),
    )
    expect(matchRow({ section: 'Вино' }, twins, 'sections')).toEqual(leftOut('several_matches'))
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
    // A section or a price that fits none of them does not tell them apart.
    expect(matchRow({ name: 'Вино', price: '4.00 €' }, menu)).toEqual(leftOut('several_matches'))
    expect(matchRow({ name: 'Вино', section: 'Чаши', price: '30,00 €' }, menu)).toEqual(
      leftOut('several_matches'),
    )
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

  it('is left out when no item is called that or has a name like it: letters are not guessed', () => {
    // The last but one ends in a Latin "a".
    for (const name of ['Суп', 'Лимонадa', 'Lemon', '—']) {
      expect(matchRow({ name }, MENU), name).toEqual(leftOut('no_match'))
    }
  })

  it('suggests the one item whose name holds every word, or has every word in it', () => {
    const lemonade = item('nd_home', ['Домашна лимонада', 'Homemade lemonade'])
    const burger = item('nd_burger', ['Бургер с телешко'])
    const menu = [lemonade, burger]
    expect(matchRow({ name: 'Лимонада' }, menu)).toEqual(suggested('nd_home', 'similar_name'))
    expect(matchRow({ name: 'LEMONADE, homemade!' }, menu)).toEqual(
      suggested('nd_home', 'similar_name'),
    )
    // The other way round, whatever the section and the price say.
    expect(matchRow({ name: 'Бургер с телешко и сирене', price: '1,00 €' }, menu)).toEqual(
      suggested('nd_burger', 'similar_name'),
    )
  })

  it('waits when a similar name fits two items, and never moves an exact one', () => {
    const red = item('nd_red', ['Червено вино'])
    const white = item('nd_white', ['Бяло вино'])
    expect(matchRow({ name: 'Вино' }, [red, white])).toEqual(leftOut('several_matches'))
    const wine = item('nd_wine', ['Вино'])
    expect(matchRow({ name: 'Вино' }, [red, wine])).toEqual(suggested('nd_wine', 'no_known_code'))
  })

  it('is a suggestion of the one item with its name, whatever the section and the price say', () => {
    for (const row of [
      { name: 'Супа', section: 'Напитки' },
      { name: 'Супа', price: '9,00 €' },
      { code: 'nd_other', name: 'Супа', section: 'Несортирани', price: '9,00 €' },
    ]) {
      expect(matchRow(row, MENU)).toEqual(suggested('nd_soup', 'no_known_code'))
    }
  })

  it('does not compare a price that none of the items with the name has', () => {
    const glass = item('nd_glass', ['Вино'], ['Чаши'], '4,00 €')
    const bottle = item('nd_bottle', ['Вино'], ['Бутилки'], '30,00 €')
    const row = { name: 'Вино', section: 'Чаши', price: '5.00' }
    expect(matchRow(row, [glass, bottle])).toEqual(suggested('nd_glass', 'no_known_code'))
    // With a known code the row is written without asking, so it still waits.
    expect(matchRow({ ...row, code: 'nd_glass' }, [glass, bottle])).toEqual(
      suggested('nd_glass', 'namesake'),
    )
  })

  it('is left out when it has no name either', () => {
    expect(matchRow({ code: 'nd_other', 'description.bg_BG': 'Текст' }, MENU)).toEqual(
      leftOut('no_name'),
    )
    expect(matchRow({}, MENU)).toEqual(leftOut('no_name'))
  })
})

describe('a row with no column that finds', () => {
  const menu: FillCandidate[] = [
    { id: 'nd_a', names: ['Кока-Кола', 'Coke'], sections: [], price: undefined },
    { id: 'nd_b', names: ['Фанта'], sections: [], price: undefined },
  ]

  it('is found by the names it brings: the one that is as it was says which item', () => {
    const row = { 'menu_name.bg_BG': 'Кока-Кола', 'menu_name.en_US': 'Coca-Cola' }
    expect(matchRow(row, menu)).toEqual({
      kind: 'suggested',
      itemId: 'nd_a',
      reason: 'no_known_code',
    })
  })

  it('is left out when its names fit two items', () => {
    const row = { 'menu_name.bg_BG': 'Фанта', 'menu_name.en_US': 'Coke' }
    expect(matchRow(row, menu)).toEqual({ kind: 'left_out', reason: 'several_matches' })
  })
})

describe('a row about a section', () => {
  const menu: FillCandidate[] = [
    { id: 'nd_x', names: ['Напитки', 'Drinks'], sections: [], price: undefined },
    { id: 'nd_y', names: ['Кухня'], sections: [], price: undefined },
  ]

  it('is found by Restro’s code with its name, or by its name', () => {
    expect(matchRow({ code: 'nd_x', section: 'Напитки' }, menu, 'sections')).toEqual({
      kind: 'matched',
      itemId: 'nd_x',
    })
    expect(matchRow({ section: 'кухня' }, menu, 'sections')).toMatchObject({ itemId: 'nd_y' })
    expect(matchRow({ 'section_name.en_US': 'Drinks' }, menu, 'sections')).toMatchObject({
      itemId: 'nd_x',
    })
    expect(matchRow({ section: 'Десерти' }, menu, 'sections')).toMatchObject({ kind: 'left_out' })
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
