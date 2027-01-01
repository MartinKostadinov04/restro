// The pure words of a venue's attributes (#1447): their keys, finding one by its name, and the
// template of one venue.
import { describe, expect, it } from 'vitest'

import {
  attributeField,
  findAttributeByName,
  isAttributeKey,
  isPublishedAttribute,
  newAttributeKey,
  publishedAttributeKey,
  venueTemplate,
  withoutPlace,
} from './attributes'
import { newId } from './ids'
import { findField, TemplateSchema } from './template'
import { VENUE_MENU_TEMPLATE } from './templates/venue-menu'
import { validateWrite } from './validate-write'

const region = { key: newAttributeKey(), label: { bg_BG: 'Регион', en_US: 'Region' } }
const supplier = { key: newAttributeKey(), label: { bg_BG: 'Доставчик' } }

describe('an attribute’s key', () => {
  it('is random, and no field every venue has can be taken for one', () => {
    const keys = Array.from({ length: 200 }, newAttributeKey)
    expect(new Set(keys).size).toBe(200)
    expect(keys.every(isAttributeKey)).toBe(true)
    const fixed = Object.values(VENUE_MENU_TEMPLATE.nodeTypes).flatMap((type) =>
      (type?.fields ?? []).map((field) => field.key),
    )
    expect(fixed.filter(isAttributeKey)).toEqual([])
    expect(isAttributeKey('attr_short')).toBe(false)
    expect(isAttributeKey(undefined)).toBe(false)
  })

  it('carries its place in a published file, and is the same one wherever it stands', () => {
    const keys = [0, 2, 10].map((place) => publishedAttributeKey(region.key, place))
    expect([...keys].sort()).toEqual(keys)
    expect(keys.every(isPublishedAttribute)).toBe(true)
    expect(keys.map(withoutPlace)).toEqual([region.key, region.key, region.key])
    expect(isPublishedAttribute(region.key)).toBe(false)
    expect(withoutPlace('abv')).toBe('abv')
  })
})

describe('finding an attribute by its name', () => {
  const both = [region, supplier]

  it('finds it by its name in any language, whatever the case and the spacing', () => {
    for (const name of ['Region', 'регион', '  REGION ']) {
      expect(findAttributeByName(both, name)).toBe(region)
    }
    expect(findAttributeByName(both, { bg_BG: 'Произход', en_US: 'region' })).toBe(region)
  })

  it('finds nothing for another name, or for none', () => {
    expect(findAttributeByName(both, 'Regions')).toBeUndefined()
    expect(findAttributeByName(both, '  ')).toBeUndefined()
    expect(findAttributeByName(both, {})).toBeUndefined()
  })
})

describe('the template of one venue', () => {
  it('is the fields every venue has, then its attributes in order', () => {
    const template = venueTemplate([
      { ...region, guestsSee: true },
      { ...supplier, guestsSee: false },
    ])
    const fixed = VENUE_MENU_TEMPLATE.nodeTypes.item?.fields ?? []
    expect(template.nodeTypes.item?.fields.map((field) => field.key)).toEqual([
      ...fixed.map((field) => field.key),
      region.key,
      supplier.key,
    ])
    expect(findField(template, 'item', region.key)?.visibility).toBe('public')
    expect(findField(template, 'item', supplier.key)?.visibility).toBe('internal')
    expect(findField(template, 'section', region.key)).toBeUndefined()
    expect(TemplateSchema.safeParse(template).success).toBe(true)
  })

  it('is the template itself for a venue without attributes', () => {
    expect(venueTemplate([])).toBe(VENUE_MENU_TEMPLATE)
  })

  it('a value is a text with languages, written in our own layer', () => {
    expect(attributeField({ ...region, guestsSee: true })).toMatchObject({
      type: 'localized_text',
      owner: 'builder',
      overridable: 'never',
      constraints: { max_length: 200 },
    })
    const template = venueTemplate([{ ...region, guestsSee: true }])
    const write = (layer: 'manual' | 'override') =>
      validateWrite(
        template,
        'item',
        {
          ...{ op: 'setField', node: { id: newId('nd') }, fieldKey: region.key },
          ...{ layer, scope: 'master', value: { bg_BG: 'Мелник' } },
        },
        { linkedToTill: true },
      ).ok
    expect(write('manual')).toBe(true)
    expect(write('override')).toBe(false)
  })
})
