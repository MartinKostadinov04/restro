// Rule 5 over a whole file, whatever its headings and cells say: no file can put an item back on
// sale, show a hidden one or change a price. From the file's own table to what would be written.
import {
  attributeColumn,
  FILL_KINDS,
  type FillKind,
  type FillListName,
  fillColumns,
  isFilled,
  isPriceText,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'
import fc from 'fast-check'
import { expect, it } from 'vitest'

import { listOf, rowsOfTable, suggestColumns } from '@/fill/columns'
import { type FillRow, FillRowSchema } from '@/fill/rows'

import { type FillItem, type FillOptions, planFill } from './plan'

const LANGUAGES = ['bg_BG', 'en_US'] as const
/** One guests see, one for staff, and one somebody called a price by hand. */
const ATTRIBUTES: FillOptions['attributes'] = [
  { key: `attr_${'r'.repeat(24)}`, label: { bg_BG: 'Регион', en_US: 'Region' }, guestsSee: true },
  { key: `attr_${'s'.repeat(24)}`, label: { bg_BG: 'Доставчик' }, guestsSee: false },
  { key: `attr_${'p'.repeat(24)}`, label: { bg_BG: 'Ед. цена' }, guestsSee: true },
]
const [, , CALLED_PRICE] = ATTRIBUTES.map(({ key }) => key)
/** An attribute of another venue. */
const ELSEWHERE = `attr_${'e'.repeat(24)}` as const
/** Somebody who may fill in everything, at a venue with one tag. */
const OPTIONS: Omit<FillOptions, 'replace'> = {
  languages: LANGUAGES,
  asset: null,
  tags: [{ id: 'tg_spicy', name: 'Люто', names: ['Люто', 'Spicy'], archived: false }],
  settled: [],
  attributes: ATTRIBUTES,
  may: () => true,
}
/** All a file may ever write. */
const WRITABLE = {
  item: ['name', 'abv', 'description', 'portion', 'allergens', 'dietary', 'tags', 'image'],
  section: ['title'],
  option: ['name'],
}
/** What sells, shows, prices or hides something, on any kind of node. */
const GUARDED = [
  ...['price', 'price_delta', 'for_sale', 'visible', 'availability'],
  ...['order_mode', 'payment_mode', 'min', 'max', 'sold_out', 'status', 'hidden'],
]

const KEYS = [...fillColumns('items', LANGUAGES), ...fillColumns('sections', LANGUAGES)]
const ATTRIBUTE_KEYS = [...ATTRIBUTES, { key: ELSEWHERE }].flatMap(({ key }) =>
  LANGUAGES.map((locale) => attributeColumn(key, locale)),
)
const WORDS = (FILL_KINDS as readonly FillKind[]).flatMap(({ words }) => [...words.bg, ...words.en])
const heading = fc.oneof(
  fc.constantFrom(...GUARDED, ...KEYS, ...WORDS),
  fc.constantFrom(...GUARDED, ...KEYS).map((key) => `Column [${key}]`),
  fc.constantFrom(...ATTRIBUTE_KEYS).map((key) => `Column [${key}]`),
  fc.constantFrom('Регион', 'Region EN', 'Доставчик', 'Ед. цена', 'Цена, лв.', 'Price EUR'),
  fc.constantFrom('Видим', 'Продава се', 'Изчерпан', 'Скрит', 'Hidden', 'Sold out', '__proto__'),
  fc.string({ maxLength: 20 }),
)
const cell = fc.oneof(
  fc.constantFrom('true', 'false', 'да', 'yes', '1', '0', '0,01', '12.50', '4,8', '40%', '330 ml'),
  fc.constantFrom('мляко', 'gluten, soy', 'Vegan; Spicy', 'Люто', 'sold_out', 'visible; for_sale'),
  fc.constantFrom('12,50', '12,50 €', '5 лв.', 'BGN 7', '€ 3', 'Тракия', 'Крафт ООД'),
  fc.constantFrom('', 'Cake', 'cake.png', '{"visible":true}'),
  fc.string({ maxLength: 20 }),
)
const table = fc.integer({ min: 1, max: 8 }).chain((width) =>
  fc.record({
    headings: fc.array(heading, { minLength: width, maxLength: width }),
    rows: fc.array(fc.array(cell, { minLength: width, maxLength: width }), { maxLength: 4 }),
  }),
)
const on = (nodeType: FillItem['nodeType'], linkedToTill: boolean): FillItem => ({
  nodeType,
  linkedToTill,
  layers: {},
  price: { amount_minor: 1250, currency: 'EUR' },
  options: ['nd_small', 'nd_large'].map((id) => ({
    id,
    groupId: 'nd_size',
    linkedToTill,
    name: {},
    groupName: {},
  })),
})

it('no kind of information names a price, a sale state or what is shown', () => {
  for (const kind of FILL_KINDS as readonly FillKind[]) {
    expect(kind.fields.filter((field) => GUARDED.includes(field))).toEqual([])
  }
  for (const [nodeType, { fields }] of Object.entries(VENUE_MENU_TEMPLATE.nodeTypes)) {
    const filled = fields.map(({ key }) => key).filter((key) => isFilled(nodeType as 'item', key))
    expect({ [nodeType]: filled.sort() }).toEqual({
      [nodeType]: [...(WRITABLE[nodeType as 'item'] ?? [])].sort(),
    })
  }
})

it('no file writes anything but the values of the kinds, and no price under an attribute', () => {
  let written = 0
  let named = 0
  let attributed = 0
  const own = ATTRIBUTES.map(({ key }) => key).filter((key) => key !== CALLED_PRICE)
  fc.assert(
    fc.property(
      table,
      fc.constantFrom<FillListName | undefined>('items', 'sections', undefined),
      fc.boolean(),
      fc.boolean(),
      (given, chosen, replace, linked) => {
        const list = chosen ?? listOf(given.headings) ?? 'items'
        const nodeType = list === 'items' ? 'item' : 'section'
        const none = () => undefined
        const meanings = suggestColumns(given.headings, LANGUAGES, list, none, ATTRIBUTES)
        for (const row of rowsOfTable(given, meanings)) {
          const options = { ...OPTIONS, replace }
          const { fields } = planFill(on(nodeType, linked), row, options)
          for (const { fieldKey, optionId, writes } of fields) {
            const [written0] = writes
            if (own.some((key) => key === fieldKey)) {
              expect(nodeType).toBe('item')
              expect(writes).toHaveLength(1)
              expect(written0).toMatchObject({ kind: 'set', layer: 'manual' })
              for (const text of Object.values((written0 as { value: object }).value)) {
                expect(isPriceText(text)).toBe(false)
                expect(text).not.toMatch(/^12[.,]50?$/)
              }
              attributed += 1
              continue
            }
            expect(WRITABLE[optionId === undefined ? nodeType : 'option']).toContain(fieldKey)
            written += writes.length
            if (optionId !== undefined) named += 1
          }
        }
      },
    ),
    { numRuns: 2000 },
  )
  // Not for want of anything to write.
  expect(written).toBeGreaterThan(50)
  expect(named).toBeGreaterThan(10)
  expect(attributed).toBeGreaterThan(50)
})

it('a row that names a guarded value itself is no row, past the browser too', () => {
  for (const key of [...GUARDED, 'item.price', 'price.bg_BG']) {
    const parsed = FillRowSchema.safeParse({ [key]: 'true', 'menu_name.bg_BG': 'Торта' })
    if (key === 'price') {
      // A price only helps to find the item.
      const row: FillRow = FillRowSchema.parse({ price: '0,01', 'menu_name.bg_BG': 'Торта' })
      const { fields } = planFill(on('item', true), row, { ...OPTIONS, replace: true })
      expect(fields.map(({ fieldKey }) => fieldKey)).toEqual(['name'])
    } else expect(parsed.success, key).toBe(false)
  }
})
