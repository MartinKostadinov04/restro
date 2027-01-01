// The attributes an upload would make (D220, #1448): what they are called, which columns are of one,
// and what stops them before anything is asked of the server.
import { type AttributeKey, newAttributeKey } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { chooseColumn, draftOf, type FillDraft, filledRows, rowViews } from './draft'
import {
  attributeProblems,
  chooseNew,
  keyed,
  nameAt,
  nameColumn,
  newAttributes,
  offersIn,
  showTo,
  withoutBlocked,
} from './new-attributes'
import type { FillAttribute, FillList } from './rows'

const OWN = `attr_${'o'.repeat(24)}` as AttributeKey
const A = `attr_${'a'.repeat(24)}` as AttributeKey
const B = `attr_${'b'.repeat(24)}` as AttributeKey
const HAS: FillAttribute = {
  key: OWN,
  label: { bg_BG: 'Доставчик', en_US: 'Supplier' },
  guestsSee: false,
}

const list = (extra: Partial<FillList> = {}): FillList => ({
  languages: ['bg_BG', 'en_US'],
  items: ['Вино', 'Бира'].map((name, at) => ({
    code: `nd_${at}`,
    name,
    names: [name],
    sections: [],
    picture_now: false,
    price: at === 0 ? '12,50 €' : '4,00 €',
  })),
  sections: [],
  tags: [],
  attributes: [HAS],
  ...extra,
})
const draftWith = (headings: string[], cells: string[][] = [], of = list()) =>
  draftOf(
    'list.csv',
    {
      items: {
        headings: ['Име', ...headings],
        rows: of.items.map(({ names: [name = ''] }, at) => [
          name,
          ...(cells[at] ?? headings.map(() => 'x')),
        ]),
      },
    },
    of,
  )
const choose = (draft: FillDraft, at: number, key = newAttributeKey()) =>
  chooseNew(draft, at, key).draft
const viewsOf = (draft: FillDraft) => rowViews(filledRows(draft), draft.candidates, draft.choices)
const problemsOf = (draft: FillDraft) =>
  attributeProblems(draft, offersIn('items', draft, draft.list, viewsOf(draft)))

describe('a new attribute of a column', () => {
  it('nothing is new until the person says so', () => {
    const draft = draftWith(['Сорт', 'Реколта'])
    expect(draft.columns.slice(1)).toEqual([
      { meaning: null, chosen: false },
      { meaning: null, chosen: false },
    ])
    expect(newAttributes(draft)).toEqual([])
  })

  it('is called as the heading, is in the main language, and guests see it', () => {
    expect(newAttributes(choose(draftWith(['Сорт']), 1, A))).toEqual([
      { key: A, label: { bg_BG: 'Сорт' }, guestsSee: true, columns: [1] },
    ])
  })

  it('takes its language from the heading, and has a name in the main one all the same', () => {
    expect(newAttributes(choose(draftWith(['Grape EN']), 1, A))).toEqual([
      { key: A, label: { bg_BG: 'Grape', en_US: 'Grape' }, guestsSee: true, columns: [1] },
    ])
  })

  it('a heading longer than a name may be ends at a word', () => {
    const heading = 'Препоръчана температура на сервиране според производителя'
    const draft = draftWith([heading])
    expect(nameAt(draft, 1)).toBe('Препоръчана температура на сервиране')
    expect(nameAt(draftWith(['Щ'.repeat(60)]), 1)).toBe('Щ'.repeat(40))
  })

  it('a second language of the same name joins it, and a third column of one does not', () => {
    let draft = choose(draftWith(['Сорт', 'Сорт EN', 'Сорт (EN)']), 1, A)
    draft = choose(draft, 2, B)
    expect(newAttributes(draft)).toMatchObject([
      { key: A, label: { bg_BG: 'Сорт', en_US: 'Сорт' }, columns: [1, 2] },
    ])
    draft = choose(draft, 3, B)
    expect(newAttributes(draft)).toMatchObject([
      { key: A, columns: [1, 2] },
      { key: B, columns: [3] },
    ])
  })

  it('two columns under other headings are joined by choosing, each with its own name', () => {
    const draft = chooseColumn(choose(draftWith(['Сорт', 'Grape']), 1, A), 2, `${A}.en_US`).draft
    expect(newAttributes(draft)).toEqual([
      { key: A, label: { bg_BG: 'Сорт', en_US: 'Grape' }, guestsSee: true, columns: [1, 2] },
    ])
    // Chosen as new again, it leaves the one it was joined to.
    expect(newAttributes(choose(draft, 2, B)).map(({ key }) => key)).toEqual([A, B])
  })

  it('is called what the person wrote, and seen by whom they said', () => {
    const named = nameColumn(choose(draftWith(['Сорт']), 1, A), 1, '  Сорт грозде ')
    expect(newAttributes(showTo(named, A, false))).toMatchObject([
      { label: { bg_BG: 'Сорт грозде' }, guestsSee: false },
    ])
    expect(newAttributes(showTo(showTo(named, A, false), A, true))).toMatchObject([
      { guestsSee: true },
    ])
  })
})

describe('what stops an attribute', () => {
  it('no name, a name of a price, a name the venue has in any language', () => {
    const draft = choose(draftWith(['Сорт']), 1, A)
    const said = (name: string) => problemsOf(nameColumn(draft, 1, name)).of.get(1)
    expect(said('  ')).toBe('no_name')
    expect(said('Ед. цена')).toBe('price_name')
    expect(said(' supplier ')).toBe('name_taken')
    expect(said('Сорт')).toBeUndefined()
  })

  it('a name of another one the upload makes', () => {
    const draft = nameColumn(choose(choose(draftWith(['Сорт', 'Реколта']), 1, A), 2, B), 2, 'сорт')
    expect([...problemsOf(draft).of]).toEqual([
      [1, 'name_taken'],
      [2, 'name_taken'],
    ])
  })

  it('takes all its columns out of the upload, and leaves the rest', () => {
    let draft = draftWith(['Сорт', 'Сорт EN', 'Порция'], [['Мавруд', 'Mavrud', '150 мл']])
    draft = nameColumn(choose(choose(draft, 1, A), 2, B), 2, '')
    const { of, blocked } = problemsOf(draft)
    expect([...of]).toEqual([[2, 'no_name']])
    const [row] = withoutBlocked(viewsOf(draft), blocked)
    expect(row?.cells).toEqual({ name: 'Вино', portion: '150 мл' })
  })

  it('cells that are what the items cost', () => {
    const offers = (one: FillDraft) => offersIn('items', one, one.list, viewsOf(one))
    const cells = [
      ['12,50', '150 мл'],
      ['4,00', '330 мл'],
    ]
    expect(offers(draftWith(['Чаша', 'Порция'], cells))).toEqual(['none', 'price', 'existing'])
    // With nothing else to fill in no row has its item yet: choosing it says so.
    const alone = draftWith(['Чаша'], [['12,50'], ['4,00']])
    expect(offers(alone)).toEqual(['none', 'new'])
    expect([...problemsOf(choose(alone, 1, A)).of]).toEqual([[1, 'prices']])
  })

  it('a list of sections makes none', () => {
    const draft = draftWith(['Сорт'])
    expect(offersIn('sections', draft, draft.list, viewsOf(draft))).toEqual(['none', 'none'])
  })
})

it('a row takes the keys its attributes got, and goes without one that was not made', () => {
  const row = {
    itemId: 'nd_0',
    cells: {
      portion: '1 l',
      [`${A}.bg_BG`]: 'Мавруд',
      [`${A}.en_US`]: 'Mavrud',
      [`${B}.bg_BG`]: 'x',
    },
    loaded: { portion: 1, [A]: 2, [B]: 3 },
  }
  const MADE = newAttributeKey()
  expect(keyed(row, (key) => (key === A ? MADE : null))).toEqual({
    itemId: 'nd_0',
    cells: { portion: '1 l', [`${MADE}.bg_BG`]: 'Мавруд', [`${MADE}.en_US`]: 'Mavrud' },
    loaded: { portion: 1, [MADE]: 2 },
  })
})
