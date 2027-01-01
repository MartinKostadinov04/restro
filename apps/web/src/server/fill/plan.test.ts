import {
  combineField,
  FIELD_TYPES,
  type FieldDefinition,
  filledFields,
  findField,
  type Layer,
  LOCALES,
  type LocalizedText,
  MEASUREMENT_UNITS,
  type ResolvedField,
  readsLayer,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { FILL_LIMITS, type FillRow } from '@/fill/rows'
import { type LayerEntry, type LayerView, layerMap } from '../item-sheet/layers'
import type { PlannedWrite } from '../item-sheet/plan'
import {
  type FillItem,
  type FillItemOption,
  type FillNodeType,
  type FillOptions,
  type FillPlan,
  planFill,
} from './plan'

const AT = '2026-12-01T10:00:00.000Z'
const entry = (value: unknown, basis: unknown | null = null): LayerEntry => ({
  value,
  basis,
  scope: 'master',
  observedAt: AT,
})
const ml = (value: number) => ({ value, unit: 'ml' })
const ASSET = `as_${'A'.repeat(22)}` as const
const OTHER_ASSET = `as_${'B'.repeat(22)}` as const
const picture = (alt: LocalizedText = {}, focal: unknown = null, asset_id = ASSET) => ({
  asset_id,
  alt,
  focal,
})

const item = (
  layers: Readonly<Record<string, LayerView>> = {},
  linkedToTill = true,
  nodeType: FillNodeType = 'item',
): FillItem => ({ nodeType, linkedToTill, layers, price: null })
const OPTIONS: FillOptions = {
  languages: ['bg_BG', 'en_US'],
  replace: false,
  asset: null,
  tags: [],
  settled: [],
  attributes: [],
  may: () => true,
}
const plan = (on: FillItem, row: FillRow, options: Partial<FillOptions> = {}) =>
  planFill(on, row, { ...OPTIONS, ...options })
const manual = (value: unknown): PlannedWrite => ({ kind: 'set', layer: 'manual', value })
const over = (basis: unknown, value: unknown): PlannedWrite => ({
  kind: 'set',
  layer: 'override',
  value,
  basis,
})

describe('the sign of a broken letter', () => {
  it('taken out of a text is a change', () => {
    const on = item({ description: { manual: entry({ bg_BG: 'b\uFFFDc' }) } })
    expect(plan(on, { 'description.bg_BG': 'bc' }, { replace: true }).cells).toMatchObject([
      { answer: 'replaces', now: 'b\uFFFDc', after: 'bc' },
    ])
  })
})

describe('an attribute of the venue (#1448)', () => {
  const GRAPE = `attr_${'g'.repeat(24)}` as const
  const UNIT_PRICE = `attr_${'p'.repeat(24)}` as const
  const attributes = [
    { key: GRAPE, label: { bg_BG: 'Сорт' }, guestsSee: true },
    { key: UNIT_PRICE, label: { bg_BG: 'Вид', en_US: 'Unit price' }, guestsSee: false },
  ]
  const cells = { [`${GRAPE}.bg_BG`]: 'Мавруд', [`${GRAPE}.en_US`]: 'Mavrud' }
  const withOnes = (on: FillItem, row: FillRow, more: Partial<FillOptions> = {}) =>
    plan(on, row, { attributes, ...more })

  it('takes its languages in one write, and keeps those it has unless they are replaced', () => {
    const write = { fieldKey: GRAPE, writes: [manual({ bg_BG: 'Мавруд', en_US: 'Mavrud' })] }
    expect(withOnes(item(), cells).fields).toEqual([write])
    const on = item({ [GRAPE]: { manual: entry({ bg_BG: 'Рубин', en_US: 'Mavrud' }) } })
    const [bg, en] = [`${GRAPE}.bg_BG`, `${GRAPE}.en_US`]
    const both = { cell: bg, now: 'Рубин', after: 'Мавруд' }
    const same = { cell: en, answer: 'same', now: 'Mavrud', after: 'Mavrud' }
    expect(withOnes(on, cells)).toMatchObject({ cells: [{ ...both, answer: 'kept' }, same] })
    expect(withOnes(on, cells).fields.flatMap(({ writes }) => writes)).toEqual([])
    const replaced = withOnes(on, cells, { replace: true })
    expect(replaced).toMatchObject({ cells: [{ ...both, answer: 'replaces' }, same] })
    expect(replaced.fields).toEqual([write])
  })

  it('takes a text of up to 200 letters', () => {
    const cell = `${GRAPE}.bg_BG` as const
    const answer = (length: number) => withOnes(item(), { [cell]: 'а'.repeat(length) }).cells
    expect(answer(200)).toMatchObject([{ answer: 'new' }])
    expect(answer(201)).toEqual([{ cell, answer: 'unusable', reason: 'too_long' }])
  })

  it('takes no price: money, the item’s own price, and nothing under the name of one', () => {
    const on = { ...item(), price: { amount_minor: 1250, currency: 'EUR' as const } }
    const said = (text: string, key: string = GRAPE) =>
      withOnes(on, { [`${key}.bg_BG`]: text }).cells.map((one) =>
        one.answer === 'unusable' ? one.reason : one.answer,
      )
    const priced = ['12,50 лв.', '€ 5', '12.50', '12,5', 'Мавруд, 12,50 евро за бутилка на масата']
    for (const text of priced) {
      expect(said(text), text).toEqual(['is_a_price'])
    }
    for (const text of ['2019', '13,5', '12', 'Мавруд 2019, 0,75 л']) {
      expect(said(text), text).toEqual(['new'])
    }
    expect(said('Мавруд', UNIT_PRICE)).toEqual(['is_a_price'])
  })
})

describe('descriptions, one language at a time', () => {
  const POS = { description: { till: entry({ bg_BG: 'От касата' }) } }

  it('fills a language that has none, and keeps the others', () => {
    const on = item({ description: { manual: entry({ bg_BG: 'Свежа' }) } })
    expect(plan(on, { 'description.en_US': 'Fresh' })).toEqual({
      cells: [{ cell: 'description.en_US', answer: 'new', now: null, after: 'Fresh' }],
      fields: [{ fieldKey: 'description', writes: [manual({ bg_BG: 'Свежа', en_US: 'Fresh' })] }],
    })
  })

  it('fills two languages with one write', () => {
    const row = { 'description.bg_BG': 'Свежа', 'description.en_US': 'Fresh' }
    expect(plan(item(), row).fields).toEqual([
      { fieldKey: 'description', writes: [manual({ bg_BG: 'Свежа', en_US: 'Fresh' })] },
    ])
  })

  it('keeps what is there, a text of the POS included, unless the box is ticked', () => {
    const row = { 'description.bg_BG': 'Наше' }
    const both = { cell: 'description.bg_BG', now: 'От касата', after: 'Наше' }
    expect(plan(item(POS), row)).toEqual({ cells: [{ ...both, answer: 'kept' }], fields: [] })
    expect(plan(item(POS), row, { replace: true })).toEqual({
      cells: [{ ...both, answer: 'replaces' }],
      fields: [
        { fieldKey: 'description', writes: [over({ bg_BG: 'От касата' }, { bg_BG: 'Наше' })] },
      ],
    })
  })

  it('goes over the text of the POS where it has one, and beside it where it has none (#1381)', () => {
    const row = { 'description.bg_BG': 'Наше', 'description.en_US': 'Ours' }
    expect(plan(item(POS), row, { replace: true }).fields).toEqual([
      {
        fieldKey: 'description',
        writes: [over({ bg_BG: 'От касата' }, { bg_BG: 'Наше' }), manual({ en_US: 'Ours' })],
      },
    ])
  })

  it('replaces our text in a language the POS has since, and leaves the older one where it is (#1381)', () => {
    const till = { bg_BG: 'От касата', en_US: 'From the POS' }
    const ours = { en_US: 'Fresh', de_DE: 'Frisch' }
    const on = item({ description: { till: entry(till), manual: entry(ours) } })
    const row = { 'description.en_US': 'Crisp' }
    expect(plan(on, row, { replace: true })).toEqual({
      cells: [{ cell: 'description.en_US', answer: 'replaces', now: 'Fresh', after: 'Crisp' }],
      fields: [{ fieldKey: 'description', writes: [over(till, { en_US: 'Crisp' })] }],
    })
  })

  it('that says what the POS says takes our own away, in that language only (#1381)', () => {
    const till = { bg_BG: 'От касата', en_US: 'From the POS' }
    const ours = { bg_BG: 'Наше', en_US: 'Fresh' }
    const on = item({ description: { till: entry(till), manual: entry(ours) } })
    const row = { 'description.en_US': 'From the POS' }
    expect(plan(on, row, { replace: true }).fields).toEqual([
      { fieldKey: 'description', writes: [manual({ bg_BG: 'Наше' })] },
    ])
  })

  it('moves an override left over from before the POS link ended into our own layer (#1381)', () => {
    const left = entry({ bg_BG: 'Наше', en_US: 'Ours' }, { bg_BG: 'От касата' })
    const on = item({ description: { override: left } }, false)
    const row = { 'description.en_US': 'Crisp' }
    expect(plan(on, row, { replace: true }).fields).toEqual([
      {
        fieldKey: 'description',
        writes: [{ kind: 'clear', layer: 'override' }, manual({ bg_BG: 'Наше', en_US: 'Crisp' })],
      },
    ])
  })

  it('has nothing to do for the text the item shows, whoever holds it', () => {
    const row = { 'description.bg_BG': ' От касата\r\n' }
    expect(plan(item(POS), row, { replace: true })).toEqual({
      cells: [{ cell: 'description.bg_BG', answer: 'same', now: 'От касата', after: 'От касата' }],
      fields: [],
    })
  })

  it('reads the line ends Windows writes inside a text as our own', () => {
    const on = item({ description: { manual: entry({ bg_BG: 'Ред 1\nРед 2' }) } })
    const row = { 'description.bg_BG': 'Ред 1\r\nРед 2' }
    expect(plan(on, row, { replace: true })).toMatchObject({
      cells: [{ answer: 'same' }],
      fields: [],
    })
    // And saves them as our own.
    expect(plan(item(), row).fields).toEqual([
      { fieldKey: 'description', writes: [manual({ bg_BG: 'Ред 1\nРед 2' })] },
    ])
  })

  it('has nothing to do for a POS text over the limit that comes back unchanged', () => {
    const long = 'a'.repeat(5001)
    const on = item({ description: { till: entry({ bg_BG: long }) } })
    expect(plan(on, { 'description.bg_BG': long }, { replace: true })).toEqual({
      cells: [{ cell: 'description.bg_BG', answer: 'same', now: long, after: long }],
      fields: [],
    })
  })

  it('cannot use a language the venue has not switched on, or a text over 5,000 characters', () => {
    const row = { 'description.de_DE': 'Frisch', 'description.en_US': 'a'.repeat(5001) }
    expect(plan(item(), row)).toEqual({
      cells: [
        { cell: 'description.en_US', answer: 'unusable', reason: 'too_long' },
        { cell: 'description.de_DE', answer: 'unusable', reason: 'language_off' },
      ],
      fields: [],
    })
    expect(plan(item(), { 'description.en_US': 'a'.repeat(5000) }).fields).toHaveLength(1)
  })
})

describe('a name on the menu', () => {
  const POS = { name: { till: entry({ bg_BG: 'КОЛА 0.33' }) } }

  it('goes in as our own, over the POS’s name or beside it, which stays as it is', () => {
    const row = { 'menu_name.bg_BG': ' Кола \n кутия ', 'menu_name.en_US': 'Coke can' }
    expect(plan(item(POS), row, { replace: true })).toEqual({
      cells: [
        { cell: 'menu_name.bg_BG', answer: 'replaces', now: 'КОЛА 0.33', after: 'Кола кутия' },
        { cell: 'menu_name.en_US', answer: 'new', now: null, after: 'Coke can' },
      ],
      fields: [
        {
          fieldKey: 'name',
          writes: [
            over({ bg_BG: 'КОЛА 0.33' }, { bg_BG: 'Кола кутия' }),
            manual({ en_US: 'Coke can' }),
          ],
        },
      ],
    })
  })

  it('is not changed by an empty cell, nor by the POS’s name beside it', () => {
    const row = { 'menu_name.bg_BG': '  ', name: 'Нещо друго', section: 'Друга', price: '1,00' }
    expect(plan(item(POS), row, { replace: true })).toEqual({ cells: [], fields: [] })
  })

  it('cannot be used over 120 characters, as by hand', () => {
    const row = { 'menu_name.en_US': 'a'.repeat(121), 'menu_name.bg_BG': 'а'.repeat(120) }
    expect(plan(item(), row).cells).toEqual([
      { cell: 'menu_name.bg_BG', answer: 'new', now: null, after: 'а'.repeat(120) },
      { cell: 'menu_name.en_US', answer: 'unusable', reason: 'too_long' },
    ])
  })

  it('of a section goes on the section only, and an item’s on an item only', () => {
    const row = { 'menu_name.en_US': 'Coke', abv: '5', 'section_name.en_US': 'Drinks' }
    const on = item({ title: { till: entry({ bg_BG: 'НАПИТКИ' }) } }, true, 'section')
    expect(plan(on, row)).toEqual({
      cells: [{ cell: 'section_name.en_US', answer: 'new', now: null, after: 'Drinks' }],
      fields: [{ fieldKey: 'title', writes: [manual({ en_US: 'Drinks' })] }],
    })
    expect(plan(item(), row).fields.map((field) => field.fieldKey)).toEqual(['name', 'abv'])
  })
})

describe('the alcohol %', () => {
  const abv = (text: string, now?: number) =>
    plan(
      item(now === undefined ? {} : { abv: { manual: entry(now) } }),
      { abv: text },
      { replace: true },
    )

  it('is one number however it is written', () => {
    for (const text of ['4,8', '4.8', ' 4,80 % ', '4.8%']) {
      expect(abv(text), text).toEqual({
        cells: [{ cell: 'abv', answer: 'new', now: null, after: '4,8' }],
        fields: [{ fieldKey: 'abv', writes: [manual(4.8)] }],
      })
      expect(abv(text, 4.8).fields, text).toEqual([])
    }
    expect([abv('0'), abv('100')].map(({ fields }) => fields[0]?.writes)).toEqual([
      [manual(0)],
      [manual(100)],
    ])
  })

  it('cannot be used when it is not a number from 0 to 100, and takes nothing away', () => {
    for (const text of ['101', '100,1', '-4', 'силно', '4,8,1', '1e1', '4 8', '0x10']) {
      expect(abv(text, 40), text).toEqual({
        cells: [{ cell: 'abv', answer: 'unusable', reason: 'not_a_percent' }],
        fields: [],
      })
    }
  })
})

describe('the portion', () => {
  it('is ours where the POS has none, and on an item made by hand', () => {
    for (const linked of [true, false]) {
      expect(plan(item({}, linked), { portion: '0,5 л' })).toEqual({
        cells: [{ cell: 'portion', answer: 'new', now: null, after: '0.5 l' }],
        fields: [{ fieldKey: 'portion', writes: [manual({ value: 0.5, unit: 'l' })] }],
      })
    }
  })

  it('over the POS’s own becomes an override with the POS’s value as its basis', () => {
    const on = item({ portion: { till: entry(ml(330)) } })
    const both = { cell: 'portion', now: '330 ml', after: '500 ml' }
    expect(plan(on, { portion: '500 мл' })).toEqual({
      cells: [{ ...both, answer: 'kept' }],
      fields: [],
    })
    expect(plan(on, { portion: '500 мл' }, { replace: true })).toEqual({
      cells: [{ ...both, answer: 'replaces' }],
      fields: [
        {
          fieldKey: 'portion',
          writes: [{ kind: 'set', layer: 'override', value: ml(500), basis: ml(330) }],
        },
      ],
    })
  })

  it('is the same when value and unit are', () => {
    const on = item({ portion: { till: entry(ml(330)) } })
    const same = { cell: 'portion', answer: 'same', now: '330 ml', after: '330 ml' }
    expect(plan(on, { portion: '330 МЛ' }, { replace: true })).toEqual({
      cells: [same],
      fields: [],
    })
  })

  it('given back as the list printed it is the same, even where typing it would be refused', () => {
    const on = item({ portion: { till: entry({ value: 1.125, unit: 'g' }) } })
    const printed = '1.125 g'
    expect(plan(on, { portion: printed }, { replace: true })).toEqual({
      cells: [{ cell: 'portion', answer: 'same', now: printed, after: printed }],
      fields: [],
    })
    expect(plan(on, { portion: '1.250 g' }, { replace: true }).cells).toEqual([
      { cell: 'portion', answer: 'unusable', reason: 'not_a_portion' },
    ])
  })

  it('that says what the POS says takes our own away', () => {
    const on = item({ portion: { till: entry(ml(330)), override: entry(ml(500), ml(330)) } })
    expect(plan(on, { portion: '330 ml' }, { replace: true })).toEqual({
      cells: [{ cell: 'portion', answer: 'replaces', now: '500 ml', after: '330 ml' }],
      fields: [{ fieldKey: 'portion', writes: [{ kind: 'clear', layer: 'override' }] }],
    })
  })

  it('cannot be used where ours lies over a POS portion that is gone', () => {
    const on = item({ portion: { override: entry(ml(500), ml(330)) } })
    for (const replace of [false, true]) {
      expect(plan(on, { portion: '250 ml' }, { replace })).toEqual({
        cells: [{ cell: 'portion', answer: 'unusable', reason: 'till_portion_gone' }],
        fields: [],
      })
    }
    expect(plan(on, { portion: '500 ml' }).cells).toMatchObject([{ answer: 'same' }])
  })

  it('cannot be used when it is not a portion', () => {
    expect(plan(item(), { portion: 'голяма' })).toEqual({
      cells: [{ cell: 'portion', answer: 'unusable', reason: 'not_a_portion' }],
      fields: [],
    })
  })
})

describe('the picture and its alternative text', () => {
  const NAMED = { picture: 'lemonade.jpg' }
  const OURS = item({ image: { manual: entry(picture({ bg_BG: 'Чаша' }, { x: 0.2, y: 0.8 })) } })
  const THEIRS = item({ image: { till: entry(picture({ bg_BG: 'От касата' })) } })

  it('fills an item that has none', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass' }
    expect(plan(item(), row, { asset: ASSET })).toEqual({
      cells: [
        { cell: 'picture', answer: 'new', now: null, after: ASSET },
        { cell: 'alt.en_US', answer: 'new', now: null, after: 'A glass' },
      ],
      fields: [{ fieldKey: 'image', writes: [manual(picture({ en_US: 'A glass' }))] }],
    })
  })

  it('keeps the alternative text in the languages the file leaves out, and no focal point', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass' }
    for (const on of [
      OURS,
      item({ image: { till: entry(picture({ bg_BG: 'Чаша' }, { x: 0, y: 0 })) } }),
    ]) {
      expect(plan(on, row, { asset: OTHER_ASSET, replace: true }).fields).toEqual([
        {
          fieldKey: 'image',
          writes: [manual(picture({ bg_BG: 'Чаша', en_US: 'A glass' }, null, OTHER_ASSET))],
        },
      ])
    }
  })

  it('is kept, and its alternative text left out with it, unless the box is ticked', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass' }
    for (const asset of [OTHER_ASSET, 'pending', null] as const) {
      expect(plan(OURS, row, { asset })).toEqual({
        cells: [
          {
            cell: 'picture',
            answer: 'kept',
            now: ASSET,
            after: asset === OTHER_ASSET ? OTHER_ASSET : null,
          },
          { cell: 'alt.en_US', answer: 'unusable', reason: 'picture_not_used' },
        ],
        fields: [],
      })
    }
  })

  it('cannot be used when its file is not here, nor can its alternative text', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass' }
    for (const on of [item(), OURS]) {
      expect(plan(on, row, { replace: true })).toEqual({
        cells: [
          { cell: 'picture', answer: 'unusable', reason: 'picture_missing' },
          { cell: 'alt.en_US', answer: 'unusable', reason: 'picture_not_used' },
        ],
        fields: [],
      })
    }
  })

  it('still going up says what it will do, and plans no write yet', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass', portion: '330 ml' }
    const planned = plan(item(), row, { asset: 'pending' })
    expect(planned.cells).toEqual([
      { cell: 'portion', answer: 'new', now: null, after: '330 ml' },
      { cell: 'picture', answer: 'new', now: null, after: null },
      { cell: 'alt.en_US', answer: 'new', now: null, after: 'A glass' },
    ])
    expect(planned.fields.map((field) => field.fieldKey)).toEqual(['portion'])
  })

  it('that the item already shows leaves the alternative text to fill in beside it', () => {
    const row = { ...NAMED, 'alt.en_US': 'A glass' }
    expect(plan(OURS, row, { asset: ASSET })).toEqual({
      cells: [
        { cell: 'picture', answer: 'same', now: ASSET, after: ASSET },
        { cell: 'alt.en_US', answer: 'new', now: null, after: 'A glass' },
      ],
      fields: [
        {
          fieldKey: 'image',
          writes: [manual(picture({ bg_BG: 'Чаша', en_US: 'A glass' }, { x: 0.2, y: 0.8 }))],
        },
      ],
    })
  })

  it('an alternative text alone needs a picture of ours', () => {
    const row = { 'alt.bg_BG': 'Лимонада', 'alt.en_US': 'Lemonade' }
    const refused = (cell: string) => ({ cell, answer: 'unusable', reason: 'no_own_picture' })
    for (const on of [item(), THEIRS]) {
      expect(plan(on, row, { replace: true })).toEqual({
        cells: [refused('alt.bg_BG'), refused('alt.en_US')],
        fields: [],
      })
    }
    expect(plan(OURS, row).cells).toEqual([
      { cell: 'alt.bg_BG', answer: 'kept', now: 'Чаша', after: 'Лимонада' },
      { cell: 'alt.en_US', answer: 'new', now: null, after: 'Lemonade' },
    ])
  })

  it('the POS photo’s own alternative text, given back as the list printed it, is the same', () => {
    expect(plan(THEIRS, { 'alt.bg_BG': 'От касата' })).toEqual({
      cells: [{ cell: 'alt.bg_BG', answer: 'same', now: 'От касата', after: 'От касата' }],
      fields: [],
    })
  })

  it('cannot use an alternative text over 300 characters', () => {
    expect(plan(OURS, { 'alt.en_US': 'a'.repeat(301) }).cells).toEqual([
      { cell: 'alt.en_US', answer: 'unusable', reason: 'too_long' },
    ])
  })
})

describe('what only says which item the row is about', () => {
  it('is never read as a change', () => {
    const row = { code: 'nd_x', section: 'Друга', name: 'Друго', price: '1,00 €' }
    expect(plan(item(), row, { replace: true })).toEqual({ cells: [], fields: [] })
  })
})

describe('whatever the item and the row hold', () => {
  const text = fc.oneof(
    fc.constantFrom('Свежа', 'Fresh', ' Fresh ', '', '   ', '=1+1', 'a'.repeat(301)),
    fc.string({ maxLength: 12 }),
  )
  const localized = fc
    .dictionary(fc.constantFrom(...LOCALES.slice(0, 4)), text, { maxKeys: 4 })
    .map((value) => value as LocalizedText)
  const portionValue = fc.record({
    value: fc.constantFrom(0.5, 330, 500),
    unit: fc.constantFrom(...MEASUREMENT_UNITS.slice(0, 3)),
  })
  const image = fc.record({
    asset_id: fc.constantFrom(ASSET, OTHER_ASSET),
    alt: localized.map(
      (alt) =>
        Object.fromEntries(
          Object.entries(alt).filter(([, one]) => one.trim() !== ''),
        ) as LocalizedText,
    ),
    focal: fc.constantFrom(null, { x: 0.5, y: 0.5 }),
  })
  const layer = (value: fc.Arbitrary<unknown>) =>
    fc.option(
      value.map((one) => entry(one)),
      { nil: undefined },
    )
  const items: fc.Arbitrary<FillItem> = fc
    .record({
      linkedToTill: fc.boolean(),
      name: fc.record({
        till: layer(localized),
        manual: layer(localized),
        override: fc.option(
          fc.tuple(localized, localized).map(([value, basis]) => entry(value, basis)),
          { nil: undefined },
        ),
      }),
      abv: fc.record({ manual: layer(fc.constantFrom(0, 4.8, 40)) }),
      description: fc.record({
        till: layer(localized),
        manual: layer(localized),
        override: fc.option(
          fc.tuple(localized, localized).map(([value, basis]) => entry(value, basis)),
          { nil: undefined },
        ),
      }),
      portion: fc.record({
        till: layer(portionValue),
        manual: layer(portionValue),
        override: fc.option(
          fc.tuple(portionValue, portionValue).map(([value, basis]) => entry(value, basis)),
          { nil: undefined },
        ),
      }),
      image: fc.record({ till: layer(image), manual: layer(image) }),
    })
    // An item without a POS link holds no POS value; an override may be left over from before.
    .map(({ linkedToTill, ...layers }) => ({
      nodeType: 'item' as const,
      linkedToTill,
      price: null,
      layers: Object.fromEntries(
        Object.entries(layers).map(([key, view]) => [
          key,
          Object.fromEntries(
            Object.entries(view).filter(
              ([name, one]) => one !== undefined && (linkedToTill || name !== 'till'),
            ),
          ),
        ]),
      ) as unknown as FillItem['layers'],
    }))
  const textCells = (prefix: 'menu_name' | 'description' | 'alt') =>
    Object.fromEntries(LOCALES.slice(0, 4).map((locale) => [`${prefix}.${locale}`, text]))
  const rows: fc.Arbitrary<FillRow> = fc.record(
    {
      code: text,
      section: text,
      name: text,
      price: text,
      ...textCells('menu_name'),
      abv: fc.oneof(fc.constantFrom('4,8', '4.8 %', '40', '0', '101', '-1'), text),
      ...textCells('description'),
      portion: fc.oneof(fc.constantFrom('330 ml', '500 мл', '0,5 г', '0.5 kg', '0 g'), text),
      picture: text,
      ...textCells('alt'),
    },
    { requiredKeys: [] },
  )
  const optionsOf = (replace: fc.Arbitrary<boolean>): fc.Arbitrary<FillOptions> =>
    fc.record({
      languages: fc.constantFrom(['bg_BG'], ['bg_BG', 'en_US', 'de_DE'] as const),
      replace,
      asset: fc.constantFrom(null, 'pending' as const, ASSET, OTHER_ASSET),
      tags: fc.constant(OPTIONS.tags),
      settled: fc.constant(OPTIONS.settled),
      attributes: fc.constant(OPTIONS.attributes),
      may: fc.constant(OPTIONS.may),
    })
  const definitionOf = (key: string): FieldDefinition => {
    const found = findField(VENUE_MENU_TEMPLATE, 'item', key)
    if (!found) throw new Error(`no item field ${key}`)
    return found
  }

  /** What the item shows in a field: core's own resolution, not the planner's. */
  const shows = (on: FillItem, key: string): ResolvedField => {
    const definition = definitionOf(key)
    const layers = [...layerMap(on.layers[key] ?? {})].filter(([name]) =>
      readsLayer(definition, on.linkedToTill, name as Layer),
    )
    return combineField({
      definition,
      layers: new Map(layers),
      linkedToTill: on.linkedToTill,
      locales: ['bg_BG'],
    }).field
  }
  const apply = (on: FillItem, planned: FillPlan): FillItem => {
    const layers: Record<string, LayerView> = { ...on.layers }
    for (const { fieldKey, writes } of planned.fields) {
      for (const write of writes) {
        const { [write.layer]: _, ...others } = layers[fieldKey] ?? {}
        layers[fieldKey] =
          write.kind === 'clear'
            ? others
            : {
                ...others,
                [write.layer]: entry(write.value, write.layer === 'override' ? write.basis : null),
              }
      }
    }
    return { ...on, layers }
  }
  const languagesOf = (value: unknown): string[] =>
    Object.entries((value ?? {}) as LocalizedText)
      .filter(([, one]) => one !== undefined && one.trim() !== '')
      .map(([locale]) => locale)
  const altOf = (value: unknown) => (value as { alt?: LocalizedText } | null)?.alt

  it('a plan writes only the fields of the kinds, only our two layers, and only valid values', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.boolean()), (on, row, options) => {
        for (const { fieldKey, writes } of planFill(on, row, options).fields) {
          expect(filledFields('item')).toContain(fieldKey)
          expect(['name', 'abv', 'description', 'portion', 'image']).toContain(fieldKey)
          expect(writes.length).toBeGreaterThan(0)
          const definition = definitionOf(fieldKey)
          for (const write of writes) {
            expect(['manual', 'override']).toContain(write.layer)
            if (write.kind === 'clear') {
              // The clears there are: ours, when the file says what the POS says, or when a text of
              // an override left over from before the POS link ended moves beside it.
              if (fieldKey === 'portion') {
                expect(write.layer).toBe('override')
                expect(on.layers.portion?.till).toBeDefined()
              } else {
                expect(['name', 'description']).toContain(fieldKey)
                expect(on.layers[fieldKey]?.[write.layer]).toBeDefined()
              }
            } else {
              expect(FIELD_TYPES[definition.type].validate(write.value, definition).ok).toBe(true)
              if (write.layer === 'override') {
                expect(['name', 'description', 'portion']).toContain(fieldKey)
                expect(on.linkedToTill).toBe(true)
                const { till, override } = on.layers[fieldKey] ?? {}
                // Without a value of the POS there is nothing new to compare with.
                expect(write.basis).toEqual(till === undefined ? override?.basis : till.value)
                if (till === undefined) expect(write.basisLocales).toEqual([])
              }
            }
          }
        }
      }),
      { numRuns: 500 },
    )
  })

  it('a plan never drops a language the item had', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.boolean()), (on, row, options) => {
        const after = apply(on, planFill(on, row, options))
        for (const key of ['name', 'description']) {
          const texts = languagesOf(shows(after, key).value)
          for (const locale of languagesOf(shows(on, key).value)) expect(texts).toContain(locale)
        }
        const alt = languagesOf(altOf(shows(after, 'image').value))
        for (const locale of languagesOf(altOf(shows(on, 'image').value)))
          expect(alt).toContain(locale)
      }),
      { numRuns: 500 },
    )
  })

  it('with "Also replace" off, a plan changes no value the item shows', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.constant(false)), (on, row, options) => {
        const planned = planFill(on, row, options)
        expect(planned.cells.filter((cell) => cell.answer === 'replaces')).toEqual([])
        const after = apply(on, planned)
        for (const key of ['name', 'description']) {
          const before = shows(on, key).value as LocalizedText | null
          const now = shows(after, key).value as LocalizedText | null
          for (const [locale, shown] of Object.entries(before ?? {}))
            expect(now?.[locale as keyof LocalizedText]).toBe(shown)
        }
        for (const key of ['portion', 'abv']) {
          const value = shows(on, key).value
          if (value !== null) expect(shows(after, key).value).toEqual(value)
        }
        const photo = shows(on, 'image').value as ReturnType<typeof picture> | null
        if (photo !== null) {
          const next = shows(after, 'image').value as ReturnType<typeof picture>
          expect(next.asset_id).toBe(photo.asset_id)
          expect(next.focal).toEqual(photo.focal)
          expect(next.alt).toMatchObject(photo.alt)
        }
      }),
      { numRuns: 500 },
    )
  })

  it('the item shows what the plan said it would', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.boolean()), (on, row, options) => {
        const planned = planFill(on, row, options)
        const again = planFill(apply(on, planned), row, options)
        for (const cell of planned.cells) {
          if (cell.answer !== 'new' && cell.answer !== 'replaces') continue
          if (
            options.asset === 'pending' &&
            !/^(menu_name|abv|description|portion)/.test(cell.cell)
          )
            continue
          expect(again.cells).toContainEqual({
            cell: cell.cell,
            answer: 'same',
            now: cell.after,
            after: cell.after,
          })
        }
      }),
      { numRuns: 500 },
    )
  })

  it('planning again after the plan is applied gives nothing to do', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.boolean()), (on, row, options) => {
        const after = apply(on, planFill(on, row, options))
        expect(planFill(after, row, options).fields).toEqual([])
      }),
      { numRuns: 500 },
    )
  })
})

describe('allergens', () => {
  const codes = (...words: string[]) => words.map((word) => ({ of: 'allergens', word }))
  const answer = (row: FillRow, on: FillItem, options: Partial<FillOptions> = {}) =>
    plan(on, row, options).cells[0]

  it('fill an item that has none; one that would lose some waits, and names them', () => {
    expect(plan(item(), { allergens: 'Мляко; eggs' })).toEqual({
      cells: [
        {
          cell: 'allergens',
          answer: 'new',
          now: null,
          after: null,
          list: { now: [], after: codes('eggs', 'milk'), goes: [] },
        },
      ],
      fields: [{ fieldKey: 'allergens', writes: [manual(['eggs', 'milk'])] }],
    })
    const on = item({ allergens: { manual: entry(['milk', 'nuts']) } })
    expect(plan(on, { allergens: 'мляко, соя' })).toEqual({
      cells: [
        expect.objectContaining({
          answer: 'kept',
          list: expect.objectContaining({ goes: codes('nuts') }),
        }),
      ],
      fields: [],
    })
    expect(plan(on, { allergens: 'мляко, соя' }, { replace: true }).fields).toEqual([
      { fieldKey: 'allergens', writes: [manual(['soybeans', 'milk'])] },
    ])
    expect(answer({ allergens: 'ядки, мляко' }, on)).toMatchObject({ answer: 'same' })
    expect(answer({ allergens: 'ядки, мляко, соя' }, on)).toMatchObject({ answer: 'new' })
  })

  it('words nobody settled are never written; once settled, what was left out is not', () => {
    const row = { allergens: 'мляко, чиния' }
    expect(plan(item(), row)).toEqual({
      cells: [{ cell: 'allergens', answer: 'unusable', reason: 'not_settled' }],
      fields: [],
    })
    const settled = [{ words: 'чиния', allergens: [] }]
    expect(plan(item(), row, { settled }).fields).toEqual([
      { fieldKey: 'allergens', writes: [manual(['milk'])] },
    ])
  })

  it('a cell with every word left out empties no list', () => {
    const on = item({ allergens: { manual: entry(['milk']) } })
    const settled = [{ words: 'продукти', allergens: [] }]
    const options = { settled, replace: true }
    expect(plan(on, { allergens: 'продукти' }, options)).toEqual({ cells: [], fields: [] })
  })

  it('go over those of the POS, which are shown before they give way', () => {
    const on = item({ allergens: { till: entry(['milk']) } })
    expect(answer({ allergens: 'мляко, ядки' }, on)).toMatchObject({
      answer: 'kept',
      list: { now: codes('milk'), goes: [] },
    })
    expect(plan(on, { allergens: 'мляко, ядки' }, { replace: true }).fields).toEqual([
      { fieldKey: 'allergens', writes: [over(['milk'], ['milk', 'nuts'])] },
    ])
  })

  it('take the place of a choice made over a value the POS no longer has', () => {
    const on = item({ allergens: { override: entry(['milk'], ['fish']) } })
    expect(plan(on, { allergens: 'мляко, ядки' }, { replace: true }).fields).toEqual([
      {
        fieldKey: 'allergens',
        writes: [{ kind: 'clear', layer: 'override' }, manual(['milk', 'nuts'])],
      },
    ])
  })
})

describe('labels and tags', () => {
  const SPICY = { id: 'tg_spicy', name: 'Люто', names: ['Люто', 'Spicy'], archived: false }
  const FRESH = { id: 'tg_fresh', name: 'Свежо', names: ['Свежо'], archived: false }
  const OLD = { id: 'tg_old', name: 'Старо', names: ['Старо'], archived: true }
  const tags = [SPICY, FRESH, OLD]
  const has = item({
    dietary: { manual: entry(['vegan']) },
    tags: { manual: entry([FRESH.id, OLD.id, 'tg_elsewhere']) },
  })
  const only =
    (...allowed: string[]): FillOptions['may'] =>
    (asked) =>
      allowed.includes(asked)

  it('are two lists from one cell, with one answer', () => {
    const { cells, fields } = plan(item(), { labels: 'Vegan; spicy' }, { tags })
    expect(cells).toEqual([
      expect.objectContaining({
        cell: 'labels',
        answer: 'new',
        list: {
          now: [],
          after: [
            { of: 'dietary', word: 'vegan' },
            { of: 'tags', word: 'Люто' },
          ],
          goes: [],
        },
      }),
    ])
    expect(fields).toEqual([
      { fieldKey: 'dietary', writes: [manual(['vegan'])] },
      { fieldKey: 'tags', writes: [manual([SPICY.id])] },
    ])
  })

  it('a filled cell is the full list; an archived tag and another venue’s stay on the item', () => {
    const waits = plan(has, { labels: 'Люто' }, { tags })
    expect(waits.cells).toMatchObject([
      {
        answer: 'kept',
        list: {
          goes: [
            { of: 'dietary', word: 'vegan' },
            { of: 'tags', word: 'Свежо' },
          ],
        },
      },
    ])
    expect(waits.fields).toEqual([])
    expect(plan(has, { labels: 'Люто' }, { tags, replace: true }).fields).toEqual([
      { fieldKey: 'dietary', writes: [manual([])] },
      { fieldKey: 'tags', writes: [manual([OLD.id, 'tg_elsewhere', SPICY.id])] },
    ])
  })

  it('whoever holds one of the two fills it in, and the item’s other list stays', () => {
    const row = { labels: 'Халал; Люто; Старо; Ново' }
    const diet = plan(has, row, { tags, replace: true, may: only('labels', 'dietary') })
    expect(diet.fields).toEqual([{ fieldKey: 'dietary', writes: [manual(['halal'])] }])
    expect(diet.cells).toMatchObject([
      { answer: 'replaces', list: { goes: [{ of: 'dietary', word: 'vegan' }] } },
      {
        reason: 'tags_not_allowed',
        words: [{ word: 'Люто' }, { word: 'Старо' }, { word: 'Ново' }],
      },
    ])
    const tagger = plan(has, row, { tags, replace: true, may: only('labels', 'tags') })
    expect(tagger.fields).toEqual([
      { fieldKey: 'tags', writes: [manual([OLD.id, 'tg_elsewhere', SPICY.id])] },
    ])
    // The label they may not change is no new tag; the new tag is one they may not add.
    expect(tagger.cells).toMatchObject([
      { answer: 'replaces' },
      { reason: 'dietary_not_allowed', words: [{ of: 'dietary', word: 'halal' }] },
      { reason: 'new_tags_not_allowed', words: [{ of: 'tags', word: 'Ново' }] },
    ])
  })

  it('a cell of which nothing may go in, or only an archived tag, empties nothing', () => {
    const options = { tags, replace: true }
    for (const [labels, may] of [
      ['Старо', () => true],
      ['Халал', only('labels', 'tags')],
      ['Ново', only('labels', 'tags')],
      ['Люто', only('labels', 'dietary')],
      [' ; , ', () => true],
    ] as const) {
      expect(plan(has, { labels }, { ...options, may }).fields, labels).toEqual([])
    }
  })

  it('a word that is too long for a tag leaves its cell out, and says so', () => {
    const { cells, fields } = plan(has, { labels: `Люто; ${'а'.repeat(41)}` }, { tags })
    expect(cells).toEqual([{ cell: 'labels', answer: 'unusable', reason: 'too_long' }])
    expect(fields).toEqual([])
  })
})

describe('the names of options', () => {
  const option = (id: string, name: LayerView, [groupId, heading] = ['nd_size', 'Размер']) =>
    ({
      id,
      groupId,
      linkedToTill: true,
      name,
      groupName: { till: entry({ bg_BG: heading }) },
    }) satisfies FillItemOption
  const pos = (bg: string): LayerView => ({ till: entry({ bg_BG: bg }) })
  const small = option('nd_small', pos('Малка'))
  const large = option('nd_large', pos('Голяма'))
  const huge = option('nd_huge', pos('Огромна'))
  const withOptions = (...options: FillItemOption[]): FillItem => ({ ...item(), options })
  const english = (names: string): FillRow => ({ 'options.en_US': names })
  const matched = (...options: [string, number | null][]) => [
    { language: 'en_US' as const, options: options.map(([id, name]) => ({ id, name })) },
  ]
  const named = (id: string, text: string) => ({
    fieldKey: 'name',
    optionId: id,
    writes: [manual({ en_US: text })],
  })
  const reason = (on: FillItem, row: FillRow, options: Partial<FillOptions> = {}) => {
    const { cells, fields } = plan(on, row, options)
    return [cells.map((cell) => ('reason' in cell ? cell.reason : cell.answer)), fields]
  }

  it('as many as the options go to them in the POS’s order, and the preview says which', () => {
    expect(plan(withOptions(small, large), english('Small; Large'))).toEqual({
      cells: [
        {
          cell: 'options.en_US',
          answer: 'new',
          now: null,
          after: null,
          names: [
            { option: 'Малка', now: null, after: 'Small' },
            { option: 'Голяма', now: null, after: 'Large' },
          ],
        },
      ],
      fields: [named('nd_small', 'Small'), named('nd_large', 'Large')],
    })
  })

  it('a comma is part of a name: "0,5 L" is one', () => {
    expect(plan(withOptions(small, large), english('0,5 L; 1,0 L')).fields).toEqual([
      named('nd_small', '0,5 L'),
      named('nd_large', '1,0 L'),
    ])
    expect(reason(withOptions(small, large), english('Small, Large'))).toEqual([
      ['options_differ'],
      [],
    ])
  })

  it.each(['Small', 'Small; Medium; Large'])(
    'more or fewer are written only as somebody matched them: %s',
    (cell) => {
      const on = withOptions(small, large)
      expect(reason(on, english(cell), { replace: true })).toEqual([['options_differ'], []])
      expect(
        plan(on, english(cell), { matched: matched(['nd_small', null], ['nd_large', 0]) }).fields,
      ).toEqual([named('nd_large', 'Small')])
      expect(plan(on, english(cell), { matched: 'leave' })).toEqual({ cells: [], fields: [] })
    },
  )

  it.each([
    ['put in another order', 'Голяма; Малка'],
    ['renamed', 'Мъничка; Голяма'],
    ['replaced by others', 'Чаша; Кана'],
  ])(
    'as many, but the options were %s after the download: only as somebody matched them',
    (_, optionsNow) => {
      const on = withOptions(small, large)
      const names = english('Large; Small')
      expect(reason(on, names, { optionsNow, replace: true })).toEqual([['options_changed'], []])
      expect(
        plan(on, names, { optionsNow, matched: matched(['nd_small', 1], ['nd_large', 0]) }).fields,
      ).toEqual([named('nd_small', 'Small'), named('nd_large', 'Large')])
      // With other numbers too it is still the numbers that are said.
      expect(reason(on, english('Small'), { optionsNow })).toEqual([['options_differ'], []])
    },
  )

  it('go in order while the options are those of the download, whatever a spreadsheet did to them', () => {
    const on = withOptions(small, large)
    for (const optionsNow of [undefined, 'Малка; Голяма', ' МАЛКА;голяма  ']) {
      expect(plan(on, english('Small; Large'), { optionsNow }).fields).toEqual([
        named('nd_small', 'Small'),
        named('nd_large', 'Large'),
      ])
    }
  })

  it('an answer about other options than there are, or with a name twice, writes nothing', () => {
    const on = withOptions(small, large)
    for (const answer of [
      matched(['nd_small', 0]),
      matched(['nd_small', 0], ['nd_huge', 1]),
      matched(['nd_small', 0], ['nd_small', 1]),
      matched(['nd_small', 0], ['nd_large', 0]),
      matched(['nd_small', 0], ['nd_large', 7]),
      matched(['nd_small', 0], ['nd_large', 1], ['nd_huge', 2]),
    ]) {
      expect(reason(on, english('A; B; C'), { matched: answer })).toEqual([['options_changed'], []])
    }
  })

  it('an answer given before the POS took an option away is not read by the order instead', () => {
    // Of three options "Small" was matched with the second; the first is gone since.
    const answer = matched(['nd_small', null], ['nd_large', 0], ['nd_huge', 1])
    expect(reason(withOptions(large, huge), english('Small; Large'), { matched: answer })).toEqual([
      ['options_changed'],
      [],
    ])
  })

  it('of two groups go group by group, and the preview names the group', () => {
    const ice = option('nd_ice', pos('С лед'), ['nd_extra', 'Добавки'])
    const { cells, fields } = plan(withOptions(small, large, ice), english('Small; Large; Ice'))
    expect(cells).toMatchObject([
      { names: [{ group: 'Размер' }, { group: 'Размер' }, { group: 'Добавки', option: 'С лед' }] },
    ])
    expect(fields.at(-1)).toEqual(named('nd_ice', 'Ice'))
  })

  it('a place without a name leaves that option as it is', () => {
    const on = withOptions(small, option('nd_large', { manual: entry({ en_US: 'Big' }) }), huge)
    expect(plan(on, english('Small; ; Huge'), { replace: true }).fields).toEqual([
      named('nd_small', 'Small'),
      named('nd_huge', 'Huge'),
    ])
    expect(plan(on, english(' ; \u200b; '))).toEqual({ cells: [], fields: [] })
  })

  it('says of an option without a name that it gets none, beside those that do', () => {
    const big = option('nd_large', { manual: entry({ en_US: 'Big' }) })
    const names = (on: FillItem, text: string, options = {}) =>
      plan(on, english(text), options).cells.flatMap((cell) => ('names' in cell ? cell.names : []))
    expect(names(withOptions(small, large, huge), 'Small;;Large')).toEqual([
      { option: 'Малка', now: null, after: 'Small' },
      { option: 'Голяма', now: null, after: null },
      { option: 'Огромна', now: null, after: 'Large' },
    ])
    const answer = matched(['nd_small', null], ['nd_large', 0])
    expect(names(withOptions(small, large), 'A; B; C', { matched: answer })).toMatchObject([
      { option: 'Малка', after: null },
      { option: 'Голяма', after: 'A' },
    ])
    // One that has a name keeps it, and is there with it: its place in the cell is seen too.
    expect(names(withOptions(small, big, huge), 'Small;;Large')).toMatchObject([
      { after: 'Small' },
      { option: 'Big', now: 'Big', after: 'Big' },
      { after: 'Large' },
    ])
    // None is there when nothing of the cell changes.
    expect(plan(withOptions(big, huge), english('Big;')).cells).toMatchObject([{ answer: 'same' }])
  })

  it('without an answer go only to the options at their places, each place seen in the preview', () => {
    const piece = fc.constantFrom('', ' ', 'a', 'b', 'c')
    const own = fc.option(fc.constantFrom('a', 'x'), { nil: undefined })
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 6 }).map((pieces) => pieces.join(';')),
        fc.array(own, { minLength: 1, maxLength: 5 }),
        (cell, held) => {
          const options = held.map((name, at) =>
            option(`nd_${at}`, {
              ...pos(`№ ${at}`),
              ...(name === undefined ? {} : { manual: entry({ en_US: name }) }),
            }),
          )
          const { cells, fields } = plan(withOptions(...options), english(cell), { replace: true })
          if (fields.length === 0) return
          const pieces = cell
            .replace(/[;\s]+$/u, '')
            .split(';')
            .map((one) => one.trim())
          expect(pieces).toHaveLength(held.length)
          const shown = cells.flatMap((one) => ('names' in one ? (one.names ?? []) : []))
          for (const [at, one] of pieces.entries()) {
            const line = shown.find((each) => each.option === `№ ${at}`)
            if (one !== '' && one === held[at]) expect(line).toBeUndefined()
            else expect(line?.after).toBe(one || (held[at] ?? null))
            const written = fields.some(({ optionId }) => optionId === `nd_${at}`)
            expect(written).toBe(one !== '' && one !== held[at])
          }
        },
      ),
    )
  })

  it('of two groups with the same options are asked about when the file tells them apart', () => {
    const ICE = ['nd_ice', 'Лед'] as [string, string]
    const on = withOptions(
      option('nd_a', pos('Със')),
      option('nd_b', pos('Без')),
      option('nd_c', pos('Със'), ICE),
      option('nd_d', pos('Без'), ICE),
    )
    const optionsNow = 'Със; Без; Със; Без'
    expect(reason(on, english('Sauce; None; Ice; None'), { optionsNow })).toEqual([
      ['options_changed'],
      [],
    ])
    expect(plan(on, english('With; None; With; None'), { optionsNow }).fields).toHaveLength(4)
  })

  it('of an item with more options than one upload takes are left out with the reason', () => {
    const many = Array.from({ length: FILL_LIMITS.options + 1 }, (_, at) =>
      option(`nd_${at}`, pos(`№ ${at}`)),
    )
    const all = many.map((_, at) => `n${at}`).join(';')
    for (const cell of ['Small', all]) {
      expect(reason(withOptions(...many), english(cell))).toEqual([['too_many_options'], []])
    }
    expect(plan(withOptions(...many.slice(1)), english(all.slice(3))).fields).toHaveLength(
      FILL_LIMITS.options,
    )
  })

  it('goes over the POS’s name only when told to, and never changes the POS’s', () => {
    const row: FillRow = { 'options.bg_BG': 'Малка; Големичка' }
    const on = withOptions(small, large)
    expect(reason(on, row)).toEqual([['kept'], []])
    expect(plan(on, row, { replace: true })).toMatchObject({
      cells: [
        { answer: 'replaces', names: [{ option: 'Голяма', now: 'Голяма', after: 'Големичка' }] },
      ],
      fields: [
        {
          optionId: 'nd_large',
          writes: [over({ bg_BG: 'Голяма' }, { bg_BG: 'Големичка' })],
        },
      ],
    })
  })

  it('reads capitals, double spaces and hidden characters as the same name, or as typed', () => {
    const on = withOptions(option('nd_small', { manual: entry({ en_US: 'Small cup' }) }), large)
    expect(plan(on, english('\ufeffSmall   cup\u200b ;\tLarge'), { replace: true }).fields).toEqual(
      [named('nd_large', 'Large')],
    )
    // A capital is a change, for it is what a guest reads.
    expect(plan(on, english('SMALL CUP; Large'), { replace: true }).fields).toHaveLength(2)
  })

  it('cannot use a language that is off, a name over 120 characters, or one for no options', () => {
    const on = withOptions(small, large)
    expect(reason(on, { 'options.de_DE': 'Klein; Groß' })).toEqual([['language_off'], []])
    expect(reason(on, english(`Small; ${'a'.repeat(121)}`))).toEqual([['too_long'], []])
    expect(reason(on, english('a; '.repeat(2000)))).toEqual([['too_long'], []])
    expect(reason(item(), english('Small; Large'))).toEqual([['options_differ'], []])
  })
})
