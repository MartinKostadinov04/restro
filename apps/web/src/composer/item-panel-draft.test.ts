import { describe, expect, it } from 'vitest'

import type { ItemSheetData } from '@/server/item-sheet/types'

import {
  changesOf,
  choose,
  codesOf,
  EMPTY_DRAFT,
  forgetLoaded,
  languageMark,
  setText,
  setValue,
  shownText,
  toggleConfirm,
} from './item-panel-draft'
import { sheetData } from './item-sheet-test-data'

const cell = (text: string | null) => ({
  text,
  ourText: text,
  provenance: text === null ? ('none' as const) : ('owned' as const),
  editable: true,
  missing: text === null,
  review: false,
})

type Over = NonNullable<Parameters<typeof sheetData>[0]>

const data = (over: Over = {}): ItemSheetData => {
  const base = sheetData()
  const name = base.fields.find((field) => field.key === 'name')!
  return sheetData({
    translations: [
      {
        fieldKey: 'name',
        definition: name.definition,
        cells: { bg_BG: cell(null), en_US: cell('Mojito') },
      },
    ],
    ...over,
  })
}

describe('what one Save sends (#1369)', () => {
  it('sends nothing for what was typed back to what it was', () => {
    let draft = setText(data(), EMPTY_DRAFT, 'name', 'en_US', 'Other')
    draft = setText(data(), draft, 'name', 'en_US', 'Mojito')
    expect(changesOf(data(), draft).edits).toEqual([])
  })

  it('sends only the changed fields, with the layers each was first touched on', () => {
    const before = data()
    let draft = setText(before, EMPTY_DRAFT, 'name', 'en_US', 'Mojito cubano')
    draft = setValue(before, draft, 'allergens', ['gluten'])
    const moved = data({
      fields: { name: { loaded: { manual: { en_US: 'theirs' }, override: null, till: null } } },
    })
    const { input } = changesOf(moved, draft)
    expect(input.edits.map((edit) => edit.fieldKey)).toEqual(['name', 'allergens'])
    expect(input.loaded?.name).toEqual(before.fields.find((field) => field.key === 'name')?.loaded)
    expect(changesOf(moved, forgetLoaded(draft, 'name')).input.loaded?.name).toEqual(
      moved.fields.find((field) => field.key === 'name')?.loaded,
    )
  })

  it('keeps "not said" and "no allergens" two different values', () => {
    const none = setValue(data(), EMPTY_DRAFT, 'allergens', [])
    expect(changesOf(data(), none).edits).toEqual([
      { kind: 'value', fieldKey: 'allergens', value: [] },
    ])
    expect(codesOf(data(), EMPTY_DRAFT, 'allergens')).toBeNull()
    expect(changesOf(data(), setValue(data(), none, 'allergens', null)).edits).toEqual([])
  })

  it('refuses a price, a portion and an alcohol that are no values, and converts the rest', () => {
    let draft = setValue(data(), EMPTY_DRAFT, 'price', '4,555')
    draft = setValue(data(), draft, 'portion', { n: '0', unit: 'ml' })
    draft = setValue(data(), draft, 'abv', '101')
    expect(changesOf(data(), draft).invalid).toEqual(['price', 'portion', 'abv'])

    draft = setValue(data(), EMPTY_DRAFT, 'price', '4,50')
    draft = setValue(data(), draft, 'portion', { n: '0,3', unit: 'l' })
    draft = setValue(data(), draft, 'abv', '0')
    expect(changesOf(data(), draft)).toMatchObject({
      invalid: [],
      edits: [
        { fieldKey: 'price', value: { amount_minor: 450, currency: 'EUR' } },
        { fieldKey: 'portion', value: { value: 0.3, unit: 'l' } },
        { fieldKey: 'abv', value: 0 },
      ],
    })
  })

  it('takes a choice back when pressed again, and typing drops it', () => {
    const over = data({
      fields: {
        name: { overTill: [{ locale: 'en_US', tillText: 'Theirs', stale: true, canKeep: true }] },
      },
    })
    const take = choose(over, EMPTY_DRAFT, 'take', 'name', 'en_US')
    // Taking the POS's name leaves ours empty: the box then means it (#1370).
    expect(shownText(over, take, 'name', 'en_US')).toBe('')
    expect(changesOf(over, take).edits).toEqual([
      { kind: 'take', fieldKey: 'name', locale: 'en_US' },
    ])
    expect(changesOf(over, choose(over, take, 'take', 'name', 'en_US')).edits).toEqual([])
    expect(
      changesOf(over, setText(over, take, 'name', 'en_US', 'Mine')).edits.map((edit) => edit.kind),
    ).toEqual(['text'])
  })

  it('marks a language that lacks a text, or has a translation to review', () => {
    const marked = data()
    expect(languageMark(marked, EMPTY_DRAFT, 'en_US')).toBeNull()
    expect(languageMark(marked, EMPTY_DRAFT, 'bg_BG')).toBe('missing')
    const typed = setText(marked, EMPTY_DRAFT, 'name', 'bg_BG', 'Мохито')
    expect(languageMark(marked, typed, 'bg_BG')).toBeNull()
  })

  it('confirms a translation only while it is flagged', () => {
    const row = data().translations[0]
    const flagged = data({
      translations: [
        {
          ...row!,
          cells: {
            en_US: {
              text: 'Mojito',
              ourText: 'Mojito',
              provenance: 'owned',
              editable: true,
              missing: false,
              review: true,
            },
          },
        },
      ],
    })
    expect(languageMark(flagged, EMPTY_DRAFT, 'en_US')).toBe('review')
    const confirmed = toggleConfirm(flagged, EMPTY_DRAFT, 'name', 'en_US')
    expect(changesOf(flagged, confirmed).edits).toEqual([
      { kind: 'confirm', fieldKey: 'name', locale: 'en_US', text: 'Mojito' },
    ])
    expect(languageMark(flagged, confirmed, 'en_US')).toBeNull()
  })
})
