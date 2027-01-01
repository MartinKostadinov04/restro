// Which permission each kind of change asks (the permissions plan, §4), over every field and every
// kind of node there is: a field added to the template without a line in `needs.ts` fails here, and
// nobody may write it until it has one.

import { describe, expect, it } from 'vitest'

import { PERMISSION_LIST, type VenueKey } from '../access'
import { newAttributeKey } from '../attributes'
import { NODE_STATUSES, NODE_TYPES, type NodeType } from '../node-types'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { fillColumnNeeds, itemFieldKeys, type MenuChange, needsOf, styleNeeds } from './needs'

const MAIN = 'bg_BG'
const edit = (change: MenuChange) => needsOf('edit', change, MAIN)

type Field = Extract<MenuChange, { kind: 'field' }>
const field = (nodeType: NodeType, fieldKey: string, more: Partial<Field> = {}): Field => ({
  kind: 'field',
  nodeType,
  fieldKey,
  layer: 'manual',
  before: null,
  after: { [MAIN]: 'Мохито' },
  isNew: false,
  ...more,
})

/** Every field of every node type, as the template has them. */
const FIELDS = Object.entries(VENUE_MENU_TEMPLATE.nodeTypes).flatMap(([nodeType, definition]) =>
  definition.fields.map(({ key }) => ({ nodeType: nodeType as NodeType, key })),
)

/** What writing each one by hand asks, in the main language where it is a text. */
const ASKED: Readonly<Record<string, readonly VenueKey[]>> = {
  'menu.title': ['menu.menu_edit'],
  'menu.intro': ['menu.menu_edit'],
  'menu.availability': ['menu.menu_edit'],
  'section.title': ['menu.section_name'],
  'section.description': ['menu.section_layout'],
  'section.image': ['menu.section_layout'],
  'section.hint_color': ['menu.section_layout'],
  'section.hint_icon': ['menu.section_layout'],
  'section.layout': ['menu.section_layout'],
  'item.name': ['menu.item_name'],
  'item.description': ['menu.item_text'],
  'item.portion': ['menu.item_text'],
  'item.abv': ['menu.item_text'],
  'item.internal_note': ['menu.item_text'],
  'item.price': ['menu.item_price'],
  'item.image': ['menu.item_photo'],
  'item.allergens': ['menu.item_diet'],
  'item.dietary': ['menu.item_diet'],
  'item.tags': ['menu.item_tags'],
  'item.availability': ['menu.item_options'],
  'item.order_mode': ['menu.item_options'],
  'item.payment_mode': ['menu.item_pay_rule'],
  'item.for_sale': ['menu.item_sold_out'],
  'item.visible': ['menu.item_hide'],
  'modifier_group.name': ['menu.item_options'],
  'modifier_group.min': ['menu.item_options'],
  'modifier_group.max': ['menu.item_options'],
  'option.name': ['menu.item_options'],
  'option.price_delta': ['menu.item_price'],
}

describe('every field there is', () => {
  it.each(FIELDS)('$nodeType.$key asks what the plan says', ({ nodeType, key }) => {
    expect(edit(field(nodeType, key))).toEqual(ASKED[`${nodeType}.${key}`])
  })

  it('and nothing beside them has a line', () => {
    expect(Object.keys(ASKED).sort()).toEqual(
      FIELDS.map(({ nodeType, key }) => `${nodeType}.${key}`).sort(),
    )
  })

  it.each(NODE_TYPES)('refuses a field nobody mapped, on a %s', (nodeType) => {
    for (const fieldKey of ['calories', 'constructor', '__proto__']) {
      for (const isNew of [false, true]) {
        for (const purpose of ['edit', 'fill', 'fill_undo'] as const) {
          expect(needsOf(purpose, field(nodeType, fieldKey, { isNew }), MAIN)).toBeNull()
        }
      }
    }
  })

  it('refuses a field on a kind of node that has none, and a kind nobody mapped', () => {
    expect(edit(field('special', 'title'))).toBeNull()
    const unknown = 'poster' as NodeType
    expect(edit(field(unknown, 'title'))).toBeNull()
    expect(edit({ kind: 'add', nodeType: unknown })).toBeNull()
    expect(edit({ kind: 'move', nodeType: unknown })).toBeNull()
    expect(
      edit({ kind: 'status', nodeType: unknown, before: 'active', after: 'hidden' }),
    ).toBeNull()
  })
})

describe('every kind of node there is', () => {
  const KINDS: Readonly<
    Record<NodeType, Readonly<Record<'add' | 'move' | 'hide' | 'archive', VenueKey | null>>>
  > = {
    menu: { add: null, move: null, hide: 'menu.menu_edit', archive: 'menu.menu_delete' },
    section: {
      add: 'menu.section_add',
      move: 'menu.section_move',
      hide: 'menu.section_hide',
      archive: 'menu.section_delete',
    },
    special: {
      add: 'menu.section_add',
      move: 'menu.section_move',
      hide: 'menu.section_hide',
      archive: 'menu.section_delete',
    },
    // An item has no parent: it is placed, never moved.
    item: { add: 'menu.item_add', move: null, hide: 'menu.item_hide', archive: 'menu.item_delete' },
    modifier_group: {
      add: 'menu.item_options',
      move: 'menu.item_options',
      hide: 'menu.item_options',
      archive: 'menu.item_options',
    },
    option: {
      add: 'menu.item_options',
      move: 'menu.item_options',
      hide: 'menu.item_options',
      archive: 'menu.item_options',
    },
  }
  const only = (key: VenueKey | null) => (key === null ? null : [key])

  it.each(NODE_TYPES)('a %s is added, moved, hidden and deleted', (nodeType) => {
    const asked = KINDS[nodeType]
    expect(edit({ kind: 'add', nodeType })).toEqual(only(asked.add))
    expect(edit({ kind: 'move', nodeType })).toEqual(only(asked.move))
    for (const before of NODE_STATUSES) {
      for (const after of NODE_STATUSES) {
        if (before === after) continue
        const deletes = before === 'archived' || after === 'archived'
        expect(edit({ kind: 'status', nodeType, before, after })).toEqual(
          only(deletes ? asked.archive : asked.hide),
        )
      }
    }
  })

  it('asks for a permission that is in the list, and is asked at a venue', () => {
    const asked = [...Object.values(ASKED).flat(), ...Object.values(KINDS).flatMap(Object.values)]
    for (const key of asked) {
      if (key !== null) expect(PERMISSION_LIST[key as VenueKey].place).toBe('venue')
    }
  })
})

describe('what the old value and the new one say', () => {
  const name = (before: unknown, after: unknown, more: Partial<Field> = {}) =>
    edit(field('item', 'name', { before, after, ...more }))

  it('a name and its translations are one write, and each language asks its own', () => {
    expect(name({ bg_BG: 'Мохито' }, { bg_BG: 'Мохито', en_US: 'Mojito' })).toEqual([
      'menu.item_translate',
    ])
    expect(name({ bg_BG: 'Мохито', en_US: 'Mojito' }, { bg_BG: 'Мохито 2', en_US: 'x' })).toEqual([
      'menu.item_name',
      'menu.item_translate',
    ])
    // A translation taken away.
    expect(name({ bg_BG: 'Мохито', en_US: 'Mojito' }, { bg_BG: 'Мохито' })).toEqual([
      'menu.item_translate',
    ])
    // The whole text taken away.
    expect(name({ bg_BG: 'Мохито', en_US: 'Mojito' }, null)).toEqual([
      'menu.item_name',
      'menu.item_translate',
    ])
  })

  it('follows the main language of the venue', () => {
    const change = field('item', 'name', { before: null, after: { en_US: 'Mojito' } })
    expect(needsOf('edit', change, 'en_US')).toEqual(['menu.item_name'])
    expect(needsOf('edit', change, 'bg_BG')).toEqual(['menu.item_translate'])
  })

  it('a text that is no map of languages asks the field’s own permission as well', () => {
    const both = ['menu.item_name', 'menu.item_translate']
    for (const after of ['Mojito', ['Mojito'], 5]) {
      expect(edit(field('item', 'name', { after }))).toEqual(both)
      expect(edit(field('item', 'name', { before: { en_GB: 'Mojito' }, after }))).toEqual(both)
    }
    // A text taken away is no such thing: it asks by the languages it had.
    const cleared = field('item', 'name', { before: { en_GB: 'Mojito' }, after: null })
    expect(edit(cleared)).toEqual(['menu.item_translate'])
  })

  it('the same words written again are never free', () => {
    const same = { bg_BG: 'Мохито' }
    expect(name(same, same)).toEqual(['menu.item_translate'])
    expect(name(same, same, { layer: 'override' })).toEqual(['menu.item_name'])
  })

  it.each([
    ['orderable', 'hidden', ['menu.item_hide']],
    ['hidden', 'orderable', ['menu.item_hide']],
    ['orderable', 'ask_waiter', ['menu.item_options']],
    ['hidden', 'ask_waiter', ['menu.item_hide', 'menu.item_options']],
    [null, null, ['menu.item_options']],
  ] as const)('how it is ordered, from %s to %s', (before, after, asked) => {
    expect(edit(field('item', 'order_mode', { before, after }))).toEqual(asked)
  })
})

describe('a new item or section', () => {
  it('comes with its name and its place, and nothing else', () => {
    const isNew = true
    expect(edit(field('item', 'name', { isNew }))).toEqual([])
    expect(edit(field('section', 'title', { isNew }))).toEqual([])
    expect(edit({ kind: 'place', isNew })).toEqual([])
    expect(edit({ kind: 'place', isNew: false })).toEqual(['menu.item_place'])
    for (const { nodeType, key } of FIELDS) {
      if (`${nodeType}.${key}` === 'item.name' || `${nodeType}.${key}` === 'section.title') continue
      expect(edit(field(nodeType, key, { isNew }))).toEqual(ASKED[`${nodeType}.${key}`])
    }
  })

  it('asks for the price and the translations it comes with', () => {
    expect(edit(field('item', 'price', { isNew: true }))).toEqual(['menu.item_price'])
    const after = { bg_BG: 'Мохито', en_US: 'Mojito' }
    expect(edit(field('item', 'name', { isNew: true, after }))).toEqual(['menu.item_translate'])
  })
})

describe('a venue’s own attribute (#1447)', () => {
  const key = newAttributeKey()

  it('asks on an item what its description asks, and is nobody’s anywhere else', () => {
    expect(edit(field('item', key))).toEqual(['menu.item_text'])
    for (const nodeType of ['menu', 'section', 'modifier_group', 'option'] as const) {
      expect(edit(field(nodeType, key))).toBeNull()
    }
    expect(itemFieldKeys(key, MAIN)).toEqual(['menu.item_text'])
    expect(itemFieldKeys(key, MAIN, 'en_US')).toEqual(['menu.item_translate'])
  })

  it('is left out of a copy', () => {
    expect(needsOf('copy', field('item', key, { isNew: true }), MAIN)).toBeNull()
  })

  it('a file fills it on an item alone, with what the same text asks by hand (#1448)', () => {
    for (const purpose of ['fill', 'fill_undo'] as const) {
      const needs = needsOf(purpose, field('item', key, { after: { bg_BG: 'Мелник' } }), MAIN)
      expect(needs).toEqual(['menu.fill_from_file', 'menu.item_text'])
      const english = needsOf(purpose, field('item', key, { after: { en_US: 'Melnik' } }), MAIN)
      expect(english).toEqual(['menu.fill_from_file', 'menu.item_translate'])
      expect(needsOf(purpose, field('section', key), MAIN)).toBeNull()
    }
    const column = (locale: 'bg_BG' | 'en_US') => fillColumnNeeds(`${key}.${locale}`, MAIN)
    expect(column('bg_BG')).toEqual([
      { field: key, needs: ['menu.fill_from_file', 'menu.item_text'] },
    ])
    expect(column('en_US')).toEqual([
      { field: key, needs: ['menu.fill_from_file', 'menu.item_translate'] },
    ])
  })
})

describe('the bulk writers', () => {
  const OTHERS: readonly MenuChange[] = [
    { kind: 'add', nodeType: 'item' },
    { kind: 'status', nodeType: 'item', before: 'active', after: 'hidden' },
    { kind: 'place', isNew: false },
    { kind: 'place', isNew: true },
    { kind: 'move', nodeType: 'section' },
    { kind: 'design' },
    { kind: 'link' },
  ]

  it.each(['fill', 'fill_undo'] as const)(
    '%s writes what the list of kinds fills in and nothing else, and asks it by hand too',
    (purpose) => {
      const written = FIELDS.filter(
        ({ nodeType, key }) => needsOf(purpose, field(nodeType, key), MAIN) !== null,
      ).map(({ nodeType, key }) => `${nodeType}.${key}`)
      expect(written.sort()).toEqual([
        'item.abv',
        'item.allergens',
        'item.description',
        'item.dietary',
        'item.image',
        'item.name',
        'item.portion',
        'item.tags',
        'option.name',
        'section.title',
      ])
      for (const key of written) {
        const [nodeType, fieldKey] = key.split('.') as [NodeType, string]
        const asks = (more: Partial<Field> = {}) =>
          needsOf(purpose, field(nodeType, fieldKey, more), MAIN)
        expect(asks()).toEqual(['menu.fill_from_file', ...(ASKED[key] ?? [])])
        // Never as the POS, and never on an item or a section of its own.
        expect(asks({ layer: 'till' })).toBeNull()
        expect(asks({ isNew: true })).toBeNull()
      }
      for (const change of OTHERS) expect(needsOf(purpose, change, MAIN)).toBeNull()
    },
  )

  it.each(['fill', 'fill_undo'] as const)(
    '%s asks a text by its languages, as by hand',
    (purpose) => {
      const before = { bg_BG: 'Мохито', en_US: 'Mojito' }
      const asks = (after: unknown) =>
        needsOf(purpose, field('item', 'name', { before, after, layer: 'override' }), MAIN)
      expect(asks({ ...before, en_US: 'Mojito!' })).toEqual([
        'menu.fill_from_file',
        'menu.item_translate',
      ])
      expect(asks({ ...before, bg_BG: 'Мохито!' })).toEqual([
        'menu.fill_from_file',
        'menu.item_name',
      ])
      expect(asks(null)).toEqual(['menu.fill_from_file', 'menu.item_name', 'menu.item_translate'])
    },
  )

  it('a column asks what its field asks, and one that only finds its row asks nothing', () => {
    const needsOfColumn = (column: string) =>
      fillColumnNeeds(column, MAIN).flatMap(({ needs }) => needs)
    expect(needsOfColumn('menu_name.en_US')).toEqual(['menu.fill_from_file', 'menu.item_translate'])
    expect(needsOfColumn('section_name.bg_BG')).toEqual([
      'menu.fill_from_file',
      'menu.section_name',
    ])
    expect(needsOfColumn('options.bg_BG')).toEqual(['menu.fill_from_file', 'menu.item_options'])
    expect(needsOfColumn('options.en_US')).toEqual(['menu.fill_from_file', 'menu.item_translate'])
    expect(needsOfColumn('alt.en_US')).toEqual(['menu.fill_from_file', 'menu.item_photo'])
    expect(needsOfColumn('abv')).toEqual(['menu.fill_from_file', 'menu.item_text'])
    expect(needsOfColumn('allergens')).toEqual(['menu.fill_from_file', 'menu.item_diet'])
    // One column, two fields, each with a permission of its own.
    expect(fillColumnNeeds('labels', MAIN)).toEqual([
      { field: 'dietary', needs: ['menu.fill_from_file', 'menu.item_diet'] },
      { field: 'tags', needs: ['menu.fill_from_file', 'menu.item_tags'] },
    ])
    for (const column of ['code', 'section', 'name', 'price', 'for_sale', 'constructor']) {
      expect(fillColumnNeeds(column, MAIN)).toEqual([])
    }
  })

  it('a copy writes only what it makes, and leaves out tags', () => {
    const copy = (change: MenuChange) => needsOf('copy', change, MAIN)
    for (const { nodeType, key } of FIELDS) {
      expect(copy(field(nodeType, key))).toBeNull()
      expect(copy(field(nodeType, key, { isNew: true, layer: 'till' }))).toBeNull()
      expect(copy(field(nodeType, key, { isNew: true }))).toEqual(
        key === 'tags' ? null : ['menu.menu_copy'],
      )
    }
    const allowed = OTHERS.filter((change) => copy(change) !== null)
    expect(allowed).toEqual([
      { kind: 'add', nodeType: 'item' },
      { kind: 'place', isNew: true },
    ])
    expect(copy({ kind: 'add', nodeType: 'menu' })).toBeNull()
  })
})

describe('what belongs to no item', () => {
  it('the design asks its own permission, and a tie to the POS is nobody’s to write', () => {
    expect(edit({ kind: 'design' })).toEqual(['design.edit'])
    expect(edit({ kind: 'link' })).toBeNull()
  })

  it('a Style is the organisation’s: saving one, and changing one that is there', () => {
    expect(styleNeeds('edit', true)).toBe('styles.save')
    expect(styleNeeds('edit', false)).toBe('styles.delete')
    for (const purpose of ['fill', 'fill_undo', 'copy'] as const) {
      expect(styleNeeds(purpose, true)).toBeNull()
    }
  })
})

describe('what a screen asks before it opens a box', () => {
  it('answers from the same table as the write', () => {
    expect(itemFieldKeys('price', MAIN)).toEqual(['menu.item_price'])
    expect(itemFieldKeys('name', MAIN, 'en_US')).toEqual(['menu.item_translate'])
    expect(itemFieldKeys('description', MAIN)).toEqual(['menu.item_text'])
    expect(itemFieldKeys('order_mode', MAIN)).toEqual(['menu.item_options'])
    expect(itemFieldKeys('constructor', MAIN)).toEqual([])
  })
})
