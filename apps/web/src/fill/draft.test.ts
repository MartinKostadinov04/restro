import { describe, expect, it } from 'vitest'

import type { FillAnswer } from '@/server/fill/plan'

import {
  chooseColumn,
  choosePicture,
  chooseRow,
  draftOf,
  exampleOf,
  type FillDraft,
  type FillRowView,
  filledRows,
  isTicked,
  nothingAllowed,
  orderedColumns,
  orderedRows,
  pictureViews,
  rowViews,
  rowWaits,
  sentRows,
  withTicks,
} from './draft'
import type { FillTable } from './file'
import { FILL_KEYS, type FillList, type FillListItem } from './rows'
import { mayFill } from './words'

const item = (code: string, name: string, extra: Partial<FillListItem> = {}): FillListItem => ({
  code,
  name,
  names: [name],
  sections: [],
  picture_now: false,
  ...extra,
})

const LIST: FillList = {
  languages: ['bg_BG', 'en_US'],
  items: [item('nd_a', 'Lemonade'), item('nd_b', 'Soup'), item('nd_c', 'Cake')],
  sections: [
    { code: 'nd_x', section: 'Drinks', names: ['Drinks', 'Напитки'] },
    { code: 'nd_y', section: 'Kitchen', names: ['Kitchen'] },
  ],
  tags: [],
  attributes: [],
}

const table = (headings: string[], ...rows: string[][]): FillTable => ({ headings, rows })

const viewsOf = (draft: FillDraft) => rowViews(filledRows(draft), draft.candidates, draft.choices)

const draftWith = (...rows: string[][]) =>
  draftOf('list.csv', { items: table(['Name', 'Portion'], ...rows) }, LIST)

describe('the columns', () => {
  const draft = draftOf(
    'list.csv',
    { items: table(['Name', 'Notes', 'Description EN', 'About'], ['Lemonade', 'x', 'Fresh', 'y']) },
    LIST,
  )

  it('start as suggested, with the menu language the list describes in', () => {
    expect(draft.columns.map((column) => column.meaning)).toEqual([
      'name',
      null,
      'description.en_US',
      null,
    ])
    expect(draft.menuLanguage).toBe('en_US')
  })

  it('swap when a meaning that is taken is chosen, and nothing left over waits', () => {
    const other = chooseColumn(draft, 2, 'name')
    expect(other.swapped).toBe(true)
    expect(other.draft.columns.map((column) => column.meaning)).toEqual([
      'description.en_US',
      null,
      'name',
      null,
    ])
    // The column that had nothing gives the other one nothing: it waits.
    const taken = chooseColumn(draft, 1, 'name')
    expect(taken.draft.columns[0]).toEqual({ meaning: 'ask', chosen: false })
    expect(taken.draft.columns[1]).toEqual({ meaning: 'name', chosen: true })
  })

  it('put what waits first', () => {
    expect(orderedColumns(chooseColumn(draft, 1, 'name').draft.columns)).toEqual([0, 1, 2, 3])
    expect(
      orderedColumns([
        { meaning: 'name', chosen: false },
        { meaning: 'ask', chosen: false },
      ]),
    ).toEqual([1, 0])
  })

  it('take the menu language of a description that is chosen', () => {
    expect(chooseColumn(draft, 3, 'description.bg_BG').draft.menuLanguage).toBe('bg_BG')
    expect(chooseColumn(draft, 3, null).draft.menuLanguage).toBe('en_US')
  })
})

describe('the rows', () => {
  it('get what the matching is sure of, and wait where it is not', () => {
    const draft = draftWith(
      ['Cake', '330 ml'],
      ['Houseplant', '1 l'],
      ['Soup of the day', '200 ml'],
      ['', ''],
    )
    const views = viewsOf(draft)
    expect(views.map((view) => [view.index, view.itemId, view.tag])).toEqual([
      [0, 'nd_c', 'suggested'],
      [1, null, 'unknown'],
      [2, 'nd_b', 'suggested'],
    ])
    // Waiting first, then what only a similar name suggested.
    expect(orderedRows(views).map((view) => view.index)).toEqual([1, 2, 0])
  })

  it('both wait when two would take one item', () => {
    const views = viewsOf(draftWith(['Soup', '1 l'], ['Soup', '2 l']))
    expect(views.map((view) => [view.itemId, view.tag])).toEqual([
      [null, 'unsure'],
      [null, 'unsure'],
    ])
    expect(views.every(rowWaits)).toBe(true)
  })

  it('swap when an item that is taken is chosen', () => {
    const draft = draftWith(['Lemonade', '330 ml'], ['Soup', '1 l'])
    const first = chooseRow(draft, viewsOf(draft), 0, 'nd_b')
    expect(first.swapped).toBe(true)
    expect(viewsOf(first.draft).map((view) => [view.itemId, view.tag])).toEqual([
      ['nd_b', 'chosen'],
      ['nd_a', 'chosen'],
    ])
    expect(first.draft.shown).toBe('nd_b')
  })

  it('make the row that loses an item to one without any wait', () => {
    const draft = draftWith(['Lemonade', '330 ml'], ['Houseplant', '1 l'])
    const given = chooseRow(draft, viewsOf(draft), 1, 'nd_a')
    expect(viewsOf(given.draft).map((view) => [view.itemId, view.tag])).toEqual([
      [null, 'unsure'],
      ['nd_a', 'chosen'],
    ])
  })

  it('stay chosen as not used, which does not wait', () => {
    const draft = draftWith(['Lemonade', '330 ml'])
    const none = chooseRow(draft, viewsOf(draft), 0, null)
    const [row] = viewsOf(none.draft)
    expect(row).toMatchObject({ itemId: null, tag: 'chosen' })
    expect(rowWaits(row as FillRowView)).toBe(false)
  })

  it('never send an item twice, however far apart its two rows lie', () => {
    const many: FillRowView[] = Array.from({ length: 40 }, (_, index) => ({
      index,
      cells: { portion: '1 l' },
      itemId: index === 1 || index === 38 ? 'nd_same' : `nd_${index}`,
      tag: 'chosen',
      similar: false,
    }))
    const sent = sentRows(many)
    expect(sent).toHaveLength(38)
    expect(sent.some((row) => row.itemId === 'nd_same')).toBe(false)
  })

  it('send only what fills the item in, a very long text cut to one over its limit', () => {
    const long = 'x'.repeat(9000)
    const [sent] = sentRows([
      {
        index: 0,
        cells: { name: 'Lemonade', price: '5,00 €', 'description.en_US': long },
        itemId: 'nd_a',
        tag: 'suggested',
        similar: false,
      },
    ])
    expect(Object.keys(sent?.cells ?? {})).toEqual(['description.en_US'])
    expect(sent?.cells['description.en_US']).toHaveLength(5001)
    expect(sent?.replace).toBe(true)
  })
})

describe('the pictures', () => {
  const file = (name: string) => ({ name })
  const viewsFor = (names: string[], draft = draftWith(['Lemonade', '1 l'])) =>
    pictureViews(names.map(file), draft.candidates, viewsOf(draft), draft.pictureChoices)

  it('get the item their name says, and swap when an item that has one is chosen', () => {
    const draft = draftWith(['Lemonade', '1 l'])
    const views = viewsFor(['soup.png', 'cake.png', 'IMG_1.png'], draft)
    expect(views.map(({ itemId, tag }) => [itemId, tag])).toEqual([
      ['nd_b', 'suggested'],
      ['nd_c', 'suggested'],
      [null, 'unsure'],
    ])
    const chosen = choosePicture(draft, views, 0, 'nd_c')
    expect(chosen.swapped).toBe(true)
    expect([...chosen.draft.pictureChoices]).toEqual([
      [0, 'nd_c'],
      [1, 'nd_b'],
    ])
    // Cake's picture gets nothing back from a file that had no item: it waits.
    const taken = choosePicture(draft, views, 2, 'nd_b')
    expect([...taken.draft.pictureChoices]).toEqual([
      [2, 'nd_b'],
      [0, 'ask'],
    ])
  })

  it('both wait when two files have one name', () => {
    expect(viewsFor(['soup.png', 'SOUP.PNG']).map((view) => view.tag)).toEqual(['unsure', 'unsure'])
  })

  it('go to the item of the row that names them, and follow that row', () => {
    const draft = draftOf(
      'list.csv',
      { items: table(['Name', 'Photo'], ['Lemonade', 'DSC_001.PNG']) },
      LIST,
    )
    const [first] = viewsFor(['dsc_001.png'], draft)
    expect(first).toMatchObject({ itemId: 'nd_a', tag: 'suggested' })
    const moved = chooseRow(draft, viewsOf(draft), 0, 'nd_b').draft
    expect(viewsFor(['dsc_001.png'], moved)[0]).toMatchObject({ itemId: 'nd_b' })
  })

  it('send the file an item gets, on its row or alone, and no alt of another file', () => {
    const rows: FillRowView[] = [
      {
        index: 0,
        cells: { picture: 'a.png', 'alt.en_US': 'A', 'description.en_US': 'Text' },
        itemId: 'nd_a',
        tag: 'suggested',
        similar: false,
      },
    ]
    const picture = (name: string, itemId: string | null) => ({
      index: 0,
      name,
      itemId,
      tag: 'chosen' as const,
      similar: false,
    })
    expect(sentRows(rows, [picture('A.png', 'nd_a'), picture('b.png', 'nd_b')])).toEqual([
      {
        itemId: 'nd_a',
        cells: { picture: 'A.png', 'alt.en_US': 'A', 'description.en_US': 'Text' },
        replace: true,
      },
      { itemId: 'nd_b', cells: { picture: 'b.png' }, replace: true },
    ])
    expect(sentRows(rows, [picture('c.png', 'nd_a')])[0]?.cells).toEqual({
      picture: 'c.png',
      'description.en_US': 'Text',
    })
  })
})

describe('the ticks', () => {
  const added: FillAnswer = { cell: 'portion', answer: 'new', now: '', after: '1 l' }
  const replaces: FillAnswer = {
    cell: 'description.en_US',
    answer: 'replaces',
    now: 'Old',
    after: 'New',
  }
  const same: FillAnswer = { cell: 'portion', answer: 'same', now: '1 l', after: '1 l' }

  it('start on for what only adds, off for what replaces, and off with no change', () => {
    expect(isTicked(new Map(), 'nd_a', [added])).toBe(true)
    expect(isTicked(new Map(), 'nd_a', [added, replaces])).toBe(false)
    expect(isTicked(new Map(), 'nd_a', [same])).toBe(false)
  })

  it('keep what the person set while the item would get the same', () => {
    const draft = draftWith(['Lemonade', '1 l'])
    const { ticks } = withTicks(draft, [{ itemId: 'nd_a', cells: [replaces] }], true)
    expect(isTicked(ticks, 'nd_a', [replaces])).toBe(true)
    // The row now brings something else: back to the rule.
    expect(isTicked(ticks, 'nd_a', [{ ...replaces, after: 'Other' }])).toBe(false)
  })
})

describe('the example', () => {
  const lemonade = item('nd_a', 'Lemonade', {
    price: '5,00 €',
    portion: '250 ml',
    'description.en_US': 'Old',
  })
  const names = { nd_a: { bg_BG: 'Лимонада', en_US: 'Lemonade' } }

  it('marks what the file brings, in the menu language', () => {
    const shown = exampleOf(
      lemonade,
      { portion: '330ml', 'description.en_US': 'New' },
      'en_US',
      names,
    )
    expect(shown).toMatchObject({
      name: { text: 'Lemonade', fromFile: false },
      price: '5,00 €',
      portion: { text: '330 ml', fromFile: true },
      description: { text: 'New', fromFile: true },
    })
    expect(exampleOf(lemonade, undefined, 'bg_BG', names)).toMatchObject({
      name: { text: 'Лимонада', fromFile: false },
      portion: { text: '250 ml', fromFile: false },
      description: { text: undefined, fromFile: false },
    })
  })

  it('shows the name and the alcohol % of the file, as the list prints them', () => {
    const row = { 'menu_name.en_US': ' Fresh\nlemonade ', abv: '4.8 %' }
    expect(exampleOf(lemonade, row, 'en_US', names, new Set(), 'bg_BG')).toMatchObject({
      name: { text: 'Fresh lemonade', fromFile: true },
      abv: { text: '4,8', fromFile: true },
    })
    expect(
      exampleOf(lemonade, { ...row, abv: 'a lot' }, 'bg_BG', names, new Set(), 'bg_BG'),
    ).toMatchObject({
      name: { text: 'Лимонада', fromFile: false },
      abv: { text: undefined, fromFile: false },
    })
  })

  it('keeps what the item has when a cell cannot be used', () => {
    expect(exampleOf(lemonade, { portion: 'a glass' }, 'en_US', names).portion).toEqual({
      text: '250 ml',
      fromFile: false,
    })
    expect(
      exampleOf(lemonade, { portion: '1 l' }, 'en_US', names, new Set(['portion'])).portion.text,
    ).toBe('250 ml')
    expect(
      exampleOf(lemonade, { 'description.en_US': 'x'.repeat(5001) }, 'en_US', names).description,
    ).toEqual({ text: 'Old', fromFile: false })
  })
})

describe('what the person may not change', () => {
  const mayOf = (...held: string[]) =>
    mayFill((key) => ['menu.fill_from_file', ...held].includes(key), 'bg_BG')
  const refusedFor = (...held: string[]) => new Set(FILL_KEYS.filter((key) => !mayOf(...held)(key)))
  const read = {
    items: table(
      ['Name', 'Name BG', 'Name EN', 'ABV'],
      ['Lemonade', 'Лимонада', 'Fresh lemonade', '0'],
    ),
  }

  it('is a column each, and never one that only finds the item', () => {
    const refused = refusedFor('menu.item_translate')
    expect(['menu_name.bg_BG', 'abv', 'picture'].every((key) => refused.has(key as never))).toBe(
      true,
    )
    expect(
      ['code', 'name', 'menu_name.en_US', 'description.en_US'].some((key) =>
        refused.has(key as never),
      ),
    ).toBe(false)
  })

  it('keeps what the column means, and leaves it out of every row', () => {
    const draft = draftOf('list.csv', read, LIST, mayOf('menu.item_translate'))
    expect(draft.columns.map((column) => column.meaning)).toEqual([
      'name',
      'menu_name.bg_BG',
      'menu_name.en_US',
      'abv',
    ])
    expect(filledRows(draft, draft.refused)).toEqual([
      { name: 'Lemonade', 'menu_name.en_US': 'Fresh lemonade' },
    ])
    expect(nothingAllowed(draft)).toBe(false)
  })

  it('is everything when nothing of the file is allowed, and nothing of a file with nothing in it', () => {
    expect(nothingAllowed(draftOf('list.csv', read, LIST, mayOf()))).toBe(true)
    const empty = { items: table(['Name', 'Notes'], ['Lemonade', 'x']) }
    expect(nothingAllowed(draftOf('list.csv', empty, LIST, mayOf()))).toBe(false)
  })
})

describe('the sections of a file', () => {
  const draft = draftOf(
    'list.xlsx',
    {
      items: table(['Name', 'Portion'], ['Soup', '300 g']),
      sections: table(['Section', 'Section BG'], ['Drinks', 'Напитки'], ['Sweets', 'Сладко']),
    },
    LIST,
  )
  const sectionsOf = ({ sections, refused }: FillDraft) =>
    sections === undefined
      ? []
      : rowViews(filledRows(sections, refused), sections.candidates, sections.choices, 'sections')

  it('are matched with the menu’s sections, and sent like the items', () => {
    expect(sectionsOf(draft)).toMatchObject([
      { itemId: 'nd_x', tag: 'suggested' },
      { itemId: null, tag: 'unknown' },
    ])
    expect(sentRows(sectionsOf(draft))).toEqual([
      { itemId: 'nd_x', cells: { 'section_name.bg_BG': 'Напитки' }, replace: true },
    ])
  })

  it('have choices of their own, and never become the example', () => {
    const { draft: chosen } = chooseRow(draft, sectionsOf(draft), 1, 'nd_y', 'sections')
    expect(sectionsOf(chosen)[1]).toMatchObject({ itemId: 'nd_y', tag: 'chosen' })
    expect(chosen.choices).toBe(draft.choices)
    expect(chosen.shown).toBe(draft.shown)
    const other = chooseColumn(chosen, 1, 'section_name.en_US', 'sections').draft
    expect(other.sections?.columns[1]).toEqual({ meaning: 'section_name.en_US', chosen: true })
    expect(other.columns).toBe(draft.columns)
  })
})
