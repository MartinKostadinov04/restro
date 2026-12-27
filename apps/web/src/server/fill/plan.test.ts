import {
  combineField,
  FIELD_TYPES,
  type FieldDefinition,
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

import type { FillRow } from '@/fill/rows'
import { type LayerEntry, type LayerView, layerMap } from '../item-sheet/layers'
import type { PlannedWrite } from '../item-sheet/plan'
import {
  FILL_FIELDS,
  type FillField,
  type FillItem,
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
  layers: Partial<Record<FillField, LayerView>> = {},
  linkedToTill = true,
): FillItem => ({
  linkedToTill,
  layers: { description: {}, portion: {}, image: {}, ...layers },
})
const OPTIONS: FillOptions = { languages: ['bg_BG', 'en_US'], replace: false, asset: null }
const plan = (on: FillItem, row: FillRow, options: Partial<FillOptions> = {}) =>
  planFill(on, row, { ...OPTIONS, ...options })
const manual = (value: unknown): PlannedWrite => ({ kind: 'set', layer: 'manual', value })
const over = (basis: unknown, value: unknown): PlannedWrite => ({
  kind: 'set',
  layer: 'override',
  value,
  basis,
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
      linkedToTill,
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
  const textCells = (prefix: 'description' | 'alt') =>
    Object.fromEntries(LOCALES.slice(0, 4).map((locale) => [`${prefix}.${locale}`, text]))
  const rows: fc.Arbitrary<FillRow> = fc.record(
    {
      code: text,
      section: text,
      name: text,
      price: text,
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
    })
  const definitionOf = (key: string): FieldDefinition => {
    const found = findField(VENUE_MENU_TEMPLATE, 'item', key)
    if (!found) throw new Error(`no item field ${key}`)
    return found
  }

  /** What the item shows in a field: core's own resolution, not the planner's. */
  const shows = (on: FillItem, key: FillField): ResolvedField => {
    const definition = definitionOf(key)
    const layers = [...layerMap(on.layers[key])].filter(([name]) =>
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
    const layers: Record<FillField, LayerView> = { ...on.layers }
    for (const { fieldKey, writes } of planned.fields) {
      for (const write of writes) {
        const { [write.layer]: _, ...others } = layers[fieldKey]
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

  it('a plan writes only the three fields, only our two layers, and only valid values', () => {
    fc.assert(
      fc.property(items, rows, optionsOf(fc.boolean()), (on, row, options) => {
        for (const { fieldKey, writes } of planFill(on, row, options).fields) {
          expect(FILL_FIELDS).toContain(fieldKey)
          expect(['description', 'portion', 'image']).toContain(fieldKey)
          expect(writes.length).toBeGreaterThan(0)
          const definition = definitionOf(fieldKey)
          for (const write of writes) {
            expect(['manual', 'override']).toContain(write.layer)
            if (write.kind === 'clear') {
              // The clears there are: ours, when the file says what the POS says, or when a text of
              // an override left over from before the POS link ended moves beside it.
              if (fieldKey === 'portion') {
                expect(write.layer).toBe('override')
                expect(on.layers.portion.till).toBeDefined()
              } else {
                expect(fieldKey).toBe('description')
                expect(on.layers.description[write.layer]).toBeDefined()
              }
            } else {
              expect(FIELD_TYPES[definition.type].validate(write.value, definition).ok).toBe(true)
              if (write.layer === 'override') {
                expect(['description', 'portion']).toContain(fieldKey)
                expect(on.linkedToTill).toBe(true)
                const { till, override } = on.layers[fieldKey]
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
        const description = languagesOf(shows(after, 'description').value)
        for (const locale of languagesOf(shows(on, 'description').value))
          expect(description).toContain(locale)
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
        const before = shows(on, 'description').value as LocalizedText | null
        const now = shows(after, 'description').value as LocalizedText | null
        for (const [locale, shown] of Object.entries(before ?? {}))
          expect(now?.[locale as keyof LocalizedText]).toBe(shown)
        const portion = shows(on, 'portion').value
        if (portion !== null) expect(shows(after, 'portion').value).toEqual(portion)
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
          if (options.asset === 'pending' && !/^(description|portion)/.test(cell.cell)) continue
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
