import type { Attribute, AttributeKey, LocalizedText, MenuDocument, NodeId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  type AttributeRow,
  attributesReducer,
  buildAttributeRows,
  nextAttribute,
  unnamedLanguages,
} from './attributes-data'

const key = (letter: string) => `attr_${letter.repeat(24)}` as AttributeKey
const node = (letter: string) => `nd_${letter.repeat(22)}` as NodeId
const attribute = (letter: string, label: LocalizedText, guestsSee = true): Attribute => ({
  key: key(letter),
  venueId: 'vn_0123456789ABCDEFGHIJKL' as Attribute['venueId'],
  label,
  guestsSee,
  sortKey: letter,
})
const document = (...held: [NodeId, string, boolean?][]) =>
  ({
    values: held.map(([nodeId, fieldKey, valid = true]) => ({ nodeId, fieldKey, valid })),
  }) as unknown as Pick<MenuDocument, 'values'>

describe('buildAttributeRows', () => {
  it('counts an item once over all menus, and only the items the view lists', () => {
    const rows = buildAttributeRows(
      [attribute('a', { bg_BG: 'Държава' }), attribute('b', { bg_BG: 'Сорт' }, false)],
      [
        document([node('1'), key('a')], [node('2'), key('a')], [node('1'), 'name']),
        // The same item in another menu, one the POS dropped, and a value that is not valid.
        document([node('1'), key('a')], [node('3'), key('a')], [node('2'), key('b'), false]),
      ],
      new Set([node('1'), node('2')]),
      new Set([key('b')]),
    )
    expect(rows).toEqual([
      {
        key: key('a'),
        label: { bg_BG: 'Държава' },
        guestsSee: true,
        items: 2,
        afterPublish: false,
      },
      { key: key('b'), label: { bg_BG: 'Сорт' }, guestsSee: false, items: 0, afterPublish: true },
    ])
  })
})

describe('the change shown before the server answers', () => {
  const rows: AttributeRow[] = ['a', 'b', 'c'].map((letter) => ({
    key: key(letter),
    label: { bg_BG: letter },
    guestsSee: true,
    items: 0,
    afterPublish: false,
  }))
  const order = (next: readonly AttributeRow[]) => next.map((row) => row.label.bg_BG).join('')

  it('moves before another one or to the end, and back to where it stood', () => {
    const moved = attributesReducer(rows, { type: 'move', key: key('c'), beforeKey: key('a') })
    expect(order(moved)).toBe('cab')
    expect(nextAttribute(rows, key('a'))).toBe(key('b'))
    const end = attributesReducer(rows, { type: 'move', key: key('a'), beforeKey: null })
    expect(order(end)).toBe('bca')
    expect(
      order(attributesReducer(end, { type: 'move', key: key('a'), beforeKey: key('b') })),
    ).toBe('abc')
  })

  it('changes one attribute and no other', () => {
    const first = rows[0] as AttributeRow
    const next = attributesReducer(rows, {
      type: 'change',
      attribute: { ...first, guestsSee: false },
    })
    expect(next.map((row) => row.guestsSee)).toEqual([false, true, true])
  })
})

describe('unnamedLanguages', () => {
  it('are the languages guests see without its name; a staff one lacks none', () => {
    const row = { label: { bg_BG: 'Държава', en_US: ' ' }, guestsSee: true }
    expect(unnamedLanguages(row, ['bg_BG', 'en_US', 'de_DE'])).toEqual(['en_US', 'de_DE'])
    expect(unnamedLanguages({ ...row, guestsSee: false }, ['bg_BG', 'en_US'])).toEqual([])
  })
})
