import { describe, expect, it } from 'vitest'

import type { ItemSheetData } from '@/server/item-sheet/types'

import {
  changesOf,
  choose,
  choosePhoto,
  codesOf,
  EMPTY_DRAFT,
  forgetLoaded,
  gapSettled,
  keepUpload,
  languageMark,
  photoAlt,
  photoFocal,
  photoShown,
  removePhoto,
  setPhotoAlt,
  setPhotoFocal,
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

describe('the photo in the draft (#1371)', () => {
  const stored = {
    assetId: 'as_stored',
    url: 'memory://stored',
    width: 10,
    height: 10,
    contentType: 'image/png',
    alt: { bg_BG: 'Чаша', de_DE: 'Glas' },
    focal: { x: 0.2, y: 0.3 },
    provenance: 'owned' as const,
    canRemove: true,
    under: null,
  }
  const pos = { ...stored, assetId: 'as_pos', alt: { bg_BG: 'От касата' }, focal: null }
  const withPhoto = (under: typeof pos | null = null) => data({ image: { ...stored, under } })
  const file = new File(['x'], 'a.png', { type: 'image/png' })
  const sent = (of: ItemSheetData, draft: Parameters<typeof changesOf>[1]) =>
    changesOf(of, draft).edits

  it('a new file keeps the description, typed or stored, and clears the focus', () => {
    const before = withPhoto()
    let draft = setPhotoAlt(before, EMPTY_DRAFT, 'en_US', 'A glass')
    draft = choosePhoto(before, draft, file)
    expect(photoFocal(before, draft)).toBeNull()
    expect(photoAlt(before, draft, 'bg_BG')).toBe('Чаша')
    expect(sent(before, keepUpload(draft, file, 'as_new'))).toEqual([
      {
        kind: 'value',
        fieldKey: 'image',
        value: {
          asset_id: 'as_new',
          alt: { bg_BG: 'Чаша', de_DE: 'Glas', en_US: 'A glass' },
          focal: null,
        },
      },
    ])
  })

  it('another file forgets the upload of the one before', () => {
    const before = withPhoto()
    const uploaded = keepUpload(choosePhoto(before, EMPTY_DRAFT, file), file, 'as_new')
    const other = new File(['y'], 'b.png', { type: 'image/png' })
    expect(choosePhoto(before, uploaded, other).photo?.assetId).toBeUndefined()
    // An upload that answers after another file was chosen is not taken.
    expect(
      keepUpload(choosePhoto(before, uploaded, other), file, 'as_new').photo?.assetId,
    ).toBeUndefined()
  })

  it('removing sends nothing but the removal, and shows the POS’s photo where it has one', () => {
    const before = withPhoto(pos)
    const draft = removePhoto(before, EMPTY_DRAFT)
    expect(photoShown(before, draft).picture?.assetId).toBe('as_pos')
    expect(photoAlt(before, draft, 'bg_BG')).toBe('От касата')
    expect(sent(before, draft)).toEqual([{ kind: 'value', fieldKey: 'image', value: null }])
    expect(photoShown(withPhoto(), removePhoto(withPhoto(), EMPTY_DRAFT)).picture).toBeNull()
  })

  it('removing a file not saved yet, over no photo, leaves nothing to save', () => {
    const before = data()
    const draft = removePhoto(before, choosePhoto(before, EMPTY_DRAFT, file))
    expect(photoShown(before, draft).picture).toBeNull()
    expect(sent(before, draft)).toEqual([])
  })

  it('Remove on a file waiting lets only that file go, and keeps what was typed', () => {
    const before = withPhoto()
    let draft = setPhotoAlt(before, EMPTY_DRAFT, 'en_US', 'A glass')
    draft = removePhoto(before, choosePhoto(before, draft, file))
    expect(photoShown(before, draft).picture?.assetId).toBe('as_stored')
    expect(photoFocal(before, draft)).toEqual({ x: 0.2, y: 0.3 })
    expect(photoAlt(before, draft, 'en_US')).toBe('A glass')
    // A removal asked for before the file was chosen still stands.
    const removed = removePhoto(before, EMPTY_DRAFT)
    const again = removePhoto(before, choosePhoto(before, removed, file))
    expect(sent(before, again)).toEqual([{ kind: 'value', fieldKey: 'image', value: null }])
  })

  it('Remove on a file waiting takes what was typed for it, and keeps what was typed before', () => {
    const before = withPhoto()
    let draft = setPhotoAlt(before, EMPTY_DRAFT, 'en_US', 'The old glass')
    draft = setPhotoFocal(before, draft, { x: 0.6, y: 0.7 })
    draft = choosePhoto(before, draft, file)
    draft = setPhotoAlt(before, draft, 'en_US', 'The new glass')
    draft = setPhotoAlt(before, draft, 'bg_BG', 'Новата чаша')
    draft = setPhotoFocal(before, draft, { x: 0.1, y: 0.1 })
    // A second file over the waiting one keeps the same memory.
    draft = choosePhoto(before, draft, new File(['y'], 'b.png', { type: 'image/png' }))
    draft = removePhoto(before, draft)
    expect(photoAlt(before, draft, 'en_US')).toBe('The old glass')
    expect(photoAlt(before, draft, 'bg_BG')).toBe('Чаша')
    expect(photoFocal(before, draft)).toEqual({ x: 0.6, y: 0.7 })
    expect(sent(before, draft)).toEqual([
      {
        kind: 'value',
        fieldKey: 'image',
        value: {
          asset_id: 'as_stored',
          alt: { bg_BG: 'Чаша', de_DE: 'Glas', en_US: 'The old glass' },
          focal: { x: 0.6, y: 0.7 },
        },
      },
    ])
    // Nothing typed before: nothing is left to save.
    let only = choosePhoto(before, EMPTY_DRAFT, file)
    only = setPhotoAlt(before, only, 'en_US', 'The new glass')
    expect(sent(before, removePhoto(before, only))).toEqual([])
  })

  it('never writes ours over the POS’s photo while a removal waits', () => {
    const before = withPhoto(pos)
    const draft = setPhotoAlt(before, removePhoto(before, EMPTY_DRAFT), 'bg_BG', 'Друго')
    expect(sent(before, draft)).toEqual([{ kind: 'value', fieldKey: 'image', value: null }])
  })

  it('ticks "no name for guests" only when every language without one has its own', () => {
    const before = data()
    const gap = { kind: 'ownname', field: 'name', locales: ['bg_BG', 'en_US'] } as const
    let draft = setText(before, EMPTY_DRAFT, 'name', 'bg_BG', 'Мохито')
    const languages = ['bg_BG', 'en_US'] as const
    expect(gapSettled(before, draft, gap, languages)).toBe(false)
    draft = setText(before, draft, 'name', 'en_US', 'Mojito cubano')
    expect(gapSettled(before, draft, gap, languages)).toBe(true)
  })

  it('sends a description or a focus only while it differs from what is stored', () => {
    const before = withPhoto()
    const typed = setPhotoAlt(before, EMPTY_DRAFT, 'bg_BG', 'Друго')
    expect(sent(before, typed)).toHaveLength(1)
    expect(changesOf(before, typed).input.loaded?.image).toEqual(
      before.fields.find((field) => field.key === 'image')?.loaded,
    )
    expect(sent(before, setPhotoAlt(before, typed, 'bg_BG', 'Чаша'))).toEqual([])
    const moved = setPhotoFocal(before, EMPTY_DRAFT, { x: 0.5, y: 0.5 })
    expect(sent(before, moved)).toHaveLength(1)
    expect(sent(before, setPhotoFocal(before, moved, { x: 0.2, y: 0.3 }))).toEqual([])
  })
})
