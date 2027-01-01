import {
  ALLERGENS,
  allergenWordsKey,
  DIETARY_LABELS,
  type Locale,
  MAX_TAG_NAME_LENGTH,
  type VenueKey,
} from '@restro/core'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import bg from '../../messages/bg.json'
import en from '../../messages/en.json'
import { FILL_LIMITS, type FillRow, type FillTag } from './rows'
import {
  ALLERGEN_NAMES,
  answersFor,
  BETWEEN_WORDS,
  DIETARY_NAMES,
  type MayFill,
  mayFill,
  readLabels,
  settledAllergens,
  tagTooLong,
  unsettled,
  wordsIn,
} from './words'

const tag = (id: string, names: string[], archived = false): FillTag => ({
  id,
  name: names[0] ?? '',
  names,
  archived,
})
const SPICY = tag('tg_spicy', ['Люто', 'Spicy'])
const OLD = tag('tg_old', ['Старо', 'Old'], true)
const TAGS = [SPICY, OLD]
const NONE = { dietary: [], tags: [] }
const all: MayFill = () => true

describe('the words Restro writes', () => {
  it('are the words its pages show', () => {
    for (const [language, messages] of [
      ['bg', bg],
      ['en', en],
    ] as const) {
      expect(ALLERGEN_NAMES[language]).toEqual(messages.options.allergens)
      expect(DIETARY_NAMES[language]).toEqual(messages.options.dietary)
    }
  })

  it('read back as what they were, without a question (property)', () => {
    const language = fc.constantFrom('bg' as const, 'en' as const)
    fc.assert(
      fc.property(fc.subarray([...ALLERGENS], { minLength: 1 }), language, (allergens, of) => {
        const cell = allergens.map((one) => ALLERGEN_NAMES[of][one]).join(BETWEEN_WORDS)
        expect(settledAllergens(cell, [])).toEqual(allergens)
      }),
    )
    // Tags with the same name as a label, and with a separator inside their names, too.
    const tags = [SPICY, tag('tg_vegan', ['Vegan', 'Веган']), tag('tg_two', ['Salt, pepper; lime'])]
    fc.assert(
      fc.property(
        fc.subarray([...DIETARY_LABELS]),
        fc.subarray(tags),
        language,
        (dietary, held, of) => {
          const words = [
            ...dietary.map((one) => DIETARY_NAMES[of][one]),
            ...held.map(({ name }) => name),
          ]
          const read = readLabels(words.join(BETWEEN_WORDS), tags, {
            dietary,
            tags: held.map(({ id }) => id),
          })
          expect(read).toEqual({
            dietary,
            tags: expect.arrayContaining(held),
            made: [],
            archived: [],
          })
          expect(read.tags).toHaveLength(held.length)
        },
      ),
    )
  })
})

describe('allergens with the person’s answers', () => {
  it('wait for every word, and take the answers in the list’s own order', () => {
    const cell = 'мляко, чиния, ядкки'
    expect(settledAllergens(cell, [])).toBeNull()
    const nuts = { words: ' ЯДККИ ', allergens: ['nuts'] as const }
    expect(settledAllergens(cell, [nuts])).toBeNull()
    expect(settledAllergens(cell, [nuts, { words: 'чиния', allergens: [] }])).toEqual([
      'milk',
      'nuts',
    ])
  })

  it('an answer to words the cell does not ask about adds nothing', () => {
    expect(settledAllergens('мляко', [{ words: 'риба', allergens: ['fish'] }])).toEqual(['milk'])
  })

  it('a row is unsettled only for somebody who may fill in allergens', () => {
    const row = { cells: { allergens: 'чиния' } }
    expect(unsettled(row, all)).toBe(true)
    expect(unsettled(row, (asked) => asked !== 'allergens')).toBe(false)
    expect(unsettled({ ...row, settled: [{ words: 'чиния', allergens: [] }] }, all)).toBe(false)
  })
})

describe('labels and tags', () => {
  it('cut at semicolons and commas; spaces, capitals and repeated words make no difference', () => {
    expect(
      readLabels('  ВЕГАН ;spicy,люто; Gluten free ,, Ново  нещо; ново нещо', TAGS, NONE),
    ).toEqual({
      dietary: ['vegan', 'gluten_free'],
      tags: [SPICY],
      archived: [],
      made: ['Ново нещо'],
    })
  })

  it('an archived tag is neither used nor made a second time', () => {
    expect(readLabels('old', TAGS, NONE)).toEqual({
      dietary: [],
      tags: [],
      archived: ['old'],
      made: [],
    })
  })

  it('a label’s word is the label also when a tag has the name, unless the item has that tag', () => {
    const vegan = tag('tg_vegan', ['Vegan'])
    expect(readLabels('vegan', [vegan], NONE)).toMatchObject({ dietary: ['vegan'], tags: [] })
    expect(readLabels('vegan', [vegan], { dietary: [], tags: [vegan.id] })).toMatchObject({
      dietary: [],
      tags: [vegan],
    })
  })

  it.each(['-', ' — ', '/', 'няма', 'Няма', 'не', 'none', 'No', 'N/A', 'n.a.', 'н/а', 'нищо', '0'])(
    '"%s" says that there is nothing, and is no new tag',
    (word) => {
      const nothing = { dietary: [], tags: [], archived: [], made: [] }
      expect(readLabels(word, TAGS, NONE)).toEqual(nothing)
      expect(readLabels(`Spicy; ${word}`, TAGS, NONE)).toEqual({ ...nothing, tags: [SPICY] })
      // Unless the venue has a tag of that name.
      const own = tag('tg_own', [word.trim()])
      expect(readLabels(word, [own], NONE)).toMatchObject({ tags: [own] })
    },
  )

  it('a word that only begins so is a new tag', () => {
    const made = ['Нямско', 'Без месо', 'No sugar', 'Навън', '0 км', '🌶️']
    expect(readLabels(made.join('; '), TAGS, NONE).made).toEqual(made)
  })

  it('a new tag has a name that fits', () => {
    const made = [['а'.repeat(MAX_TAG_NAME_LENGTH)], ['а'.repeat(MAX_TAG_NAME_LENGTH + 1)]]
    expect(made.map((names) => tagTooLong({ made: names }))).toEqual([false, true])
  })
})

describe('the step’s words', () => {
  const rows = (...cells: FillRow[]) => cells.map((one) => ({ cells: one }))

  it('each once, however many items have it and however it is written', () => {
    const found = wordsIn(
      rows(
        { allergens: 'чиния, ядкки', labels: 'Ново; Old' },
        { allergens: ' ЧИНИЯ ', labels: 'ново, ново' },
        { allergens: 'мляко', labels: 'Spicy; Vegan' },
      ),
      TAGS,
      all,
    )
    expect(found.questions).toEqual([
      { key: allergenWordsKey('чиния'), words: 'чиния', suggested: [], items: 2 },
      { key: allergenWordsKey('ядкки'), words: 'ядкки', suggested: ['nuts'], items: 1 },
    ])
    expect(found.made).toEqual([expect.objectContaining({ words: 'Ново', items: 2 })])
    expect(found.archived).toEqual([expect.objectContaining({ words: 'Old', items: 1 })])
  })

  it('none when every word is known, nor of a column the person may not fill in', () => {
    const nothing = { questions: [], made: [], archived: [] }
    expect(wordsIn(rows({ allergens: 'мляко', labels: 'Люто' }), TAGS, all)).toEqual(nothing)
    const unknown = rows({ allergens: 'чиния', labels: 'Ново; Old' })
    expect(wordsIn(unknown, TAGS, () => false)).toEqual(nothing)
  })

  it('a cell that is too long asks nothing: it is not used', () => {
    const long = `чиния ${'а'.repeat(FILL_LIMITS.wordsLength)}`
    expect(wordsIn(rows({ allergens: long, labels: long }), TAGS, all)).toEqual({
      questions: [],
      made: [],
      archived: [],
    })
  })

  it('a row is sent with the answers to its own words only', () => {
    const answers = new Map([
      [allergenWordsKey('ЧИНИЯ'), []],
      [allergenWordsKey('друго'), ['milk' as const]],
    ])
    expect(answersFor({ allergens: 'чиния, ядкки' }, answers)).toEqual([
      { words: 'чиния', allergens: [] },
    ])
  })
})

describe('who may fill in what', () => {
  const may = (...held: VenueKey[]) =>
    mayFill((key) => ['menu.fill_from_file', ...held].includes(key), 'bg_BG' as Locale)
  const asked = ['allergens', 'labels', 'dietary', 'tags', 'new_tags'] as const
  const answers = (who: MayFill) => asked.filter(who)

  it('labels and tags is one column for two permissions, and a new tag asks for one more', () => {
    expect(answers(may())).toEqual([])
    expect(answers(may('menu.item_diet'))).toEqual(['allergens', 'labels', 'dietary'])
    expect(answers(may('menu.item_tags'))).toEqual(['labels', 'tags'])
    expect(answers(may('menu.tags_edit'))).toEqual([])
    expect(answers(may('menu.item_tags', 'menu.tags_edit'))).toEqual(['labels', 'tags', 'new_tags'])
  })
})
