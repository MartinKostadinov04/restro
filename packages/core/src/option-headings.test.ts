import { describe, expect, it } from 'vitest'

import type { MenuDocument } from './document/types'
import type { NodeId } from './ids'
import type { Locale, LocalizedText } from './locales'
import {
  HeadingTextsSchema,
  MAX_HEADING_LENGTH,
  posHeadings,
  withHeadingTranslations,
} from './option-headings'
import type { ResolvedMenu } from './resolve/types'

const VENUE = 'vn_one'
const group = (n: number) => `nd_group${n}` as NodeId
type Row = MenuDocument['values'][number]
const row = (nodeId: NodeId, value: unknown, more: Partial<Row> = {}): Row =>
  ({ nodeId, fieldKey: 'name', layer: 'till', scope: 'master', value, valid: true, ...more }) as Row
const docOf = (values: Row[], statuses: Record<string, string> = {}) =>
  ({
    menu: { venueId: VENUE },
    nodes: [...new Set(values.map(({ nodeId }) => nodeId))].map((id) => ({
      id,
      type: id.startsWith('nd_group') ? 'modifier_group' : 'item',
      status: statuses[id] ?? 'active',
    })),
    values,
  }) as unknown as MenuDocument
const wordsOf = (doc: MenuDocument) =>
  Object.fromEntries([...posHeadings(doc)].map(([id, { words }]) => [id, words]))

describe('posHeadings', () => {
  it('takes what the POS calls a group, and nothing made by hand', () => {
    const doc = docOf([
      row(group(1), { bg_BG: 'Добавки' }),
      row(group(2), { bg_BG: 'Наши добавки' }, { layer: 'manual' }),
      row(group(3), { bg_BG: '  ' }),
      row(group(4), { bg_BG: 'Повредено' }, { valid: false }),
      row('nd_item' as NodeId, { bg_BG: 'Супа' }),
      row(group(5), { min: 1 }, { fieldKey: 'min' }),
      row(group(6), { bg_BG: 'х'.repeat(MAX_HEADING_LENGTH + 1) }),
    ])
    expect(wordsOf(doc)).toEqual({ [group(1)]: 'Добавки' })
  })

  it('leaves out an archived group', () => {
    const doc = docOf([row(group(1), { bg_BG: 'Добавки' })], { [group(1)]: 'archived' })
    expect(wordsOf(doc)).toEqual({})
  })

  it('prefers the venue’s own text whichever row comes first, and no other venue’s', () => {
    const own = row(group(1), { bg_BG: 'За тук' }, { scope: `venue:${VENUE}` as Row['scope'] })
    const shared = row(group(1), { bg_BG: 'За всички' })
    const other = row(group(1), { bg_BG: 'Другаде' }, { scope: 'venue:vn_two' as Row['scope'] })
    expect(wordsOf(docOf([own, shared, other]))).toEqual({ [group(1)]: 'За тук' })
    expect(wordsOf(docOf([other, shared, own]))).toEqual({ [group(1)]: 'За тук' })
  })

  it('knows a group named in two languages by the same words, whatever their order', () => {
    const one = docOf([row(group(1), { bg_BG: 'Добавки', en_US: 'Extras' })])
    const two = docOf([row(group(1), { en_US: 'Extras', bg_BG: 'Добавки' })])
    expect(wordsOf(one)).toEqual(wordsOf(two))
  })
})

describe('withHeadingTranslations', () => {
  const resolvedOf = (names: Record<string, LocalizedText>) =>
    ({
      modifierGroups: Object.fromEntries(
        Object.entries(names).map(([id, value]) => [id, { id, fields: { name: { value } } }]),
      ),
    }) as unknown as ResolvedMenu
  const namesOf = (menu: ResolvedMenu) =>
    Object.values(menu.modifierGroups).map(({ fields }) => fields.name?.value)
  const headings = posHeadings(
    docOf([
      row(group(1), { bg_BG: 'Нещо към бирата' }),
      row(group(2), { bg_BG: 'Нещо към бирата' }),
    ]),
  )
  const label = { en_US: 'With your beer', de_DE: 'Zum Bier' }
  const translations = [{ words: 'Нещо към бирата', label }]

  it('fills each language the group lacks, and never one it has', () => {
    const menu = resolvedOf({
      [group(1)]: { bg_BG: 'Нещо към бирата' },
      [group(2)]: { bg_BG: 'Преименувано', en_US: 'By hand' },
    })
    expect(
      namesOf(withHeadingTranslations(menu, headings, translations, ['bg_BG', 'en_US', 'de_DE'])),
    ).toEqual([
      { bg_BG: 'Нещо към бирата', ...label },
      { bg_BG: 'Преименувано', en_US: 'By hand', de_DE: 'Zum Bier' },
    ])
  })

  it('takes only the languages asked for, and changes nothing without a translation', () => {
    const menu = resolvedOf({ [group(1)]: { bg_BG: 'Нещо към бирата' } })
    expect(
      namesOf(withHeadingTranslations(menu, headings, translations, ['bg_BG', 'en_US'])),
    ).toEqual([{ bg_BG: 'Нещо към бирата', en_US: 'With your beer' }])
    expect(withHeadingTranslations(menu, headings, [], ['bg_BG', 'en_US'])).toBe(menu)
    const renamed = [{ words: 'Екстри', label: { en_US: 'Extras' } }]
    expect(namesOf(withHeadingTranslations(menu, headings, renamed, ['en_US']))).toEqual([
      { bg_BG: 'Нещо към бирата' },
    ])
  })
})

describe('the common headings Restro translates itself (#1446)', () => {
  const LANGUAGES = ['bg_BG', 'en_US', 'de_DE'] as const
  const named = (
    name: LocalizedText,
    label?: LocalizedText,
    locales: readonly Locale[] = LANGUAGES,
  ) => {
    const menu = {
      modifierGroups: { [group(1)]: { id: group(1), fields: { name: { value: name } } } },
    } as unknown as ResolvedMenu
    const headings = posHeadings(docOf([row(group(1), { bg_BG: 'Размер' })]))
    const translations = label === undefined ? [] : [{ words: 'Размер', label }]
    return Object.values(
      withHeadingTranslations(menu, headings, translations, locales).modifierGroups,
    )[0]?.fields.name?.value
  }

  it('fill the languages with no words: after the venue’s translation, before another language', () => {
    expect(named({ bg_BG: 'Размер' })).toEqual({ bg_BG: 'Размер', en_US: 'Size', de_DE: 'Größe' })
    expect(named({ bg_BG: 'Размер' }, { en_US: 'How big?' })).toEqual({
      ...{ bg_BG: 'Размер', en_US: 'How big?', de_DE: 'Größe' },
    })
  })

  it('never replace words that are there, whoever wrote them', () => {
    const own = { bg_BG: 'Размер', en_US: 'Glass', de_DE: 'Glas' }
    expect(named(own, { en_US: 'How big?' })).toEqual(own)
  })

  it('translate what guests would read, so a heading renamed by hand keeps its new meaning', () => {
    expect(named({ bg_BG: 'За двама ли е?' })).toEqual({ bg_BG: 'За двама ли е?' })
    expect(named({ bg_BG: 'Сос' })).toEqual({ bg_BG: 'Сос', en_US: 'Sauce', de_DE: 'Soße' })
    // The main language comes first, here English, and its words are not on the list.
    const words = { en_US: 'Glass', bg_BG: 'Размер' }
    expect(named(words, undefined, ['en_US', 'bg_BG', 'de_DE'])).toEqual(words)
  })

  it('fill only the languages asked for, and leave the venue’s main language as it is written', () => {
    expect(named({ bg_BG: 'Размер' }, undefined, ['bg_BG', 'en_US'])).toEqual({
      ...{ bg_BG: 'Размер', en_US: 'Size' },
    })
    // The POS writes Bulgarian into a venue whose main language is English.
    expect(named({ en_US: 'Размер' }, undefined, ['en_US', 'bg_BG'])).toEqual({
      ...{ en_US: 'Размер', bg_BG: 'Размер' },
    })
  })
})

describe('HeadingTextsSchema', () => {
  it('takes a text or an emptied one per language, and no empty change', () => {
    expect(HeadingTextsSchema.parse({ en_US: ' Extras ', de_DE: ' ' })).toEqual({
      en_US: 'Extras',
      de_DE: '',
    })
    for (const bad of [{}, { xx: 'Extras' }, { en_US: 'x'.repeat(MAX_HEADING_LENGTH + 1) }]) {
      expect(HeadingTextsSchema.safeParse(bad).success).toBe(false)
    }
  })
})
