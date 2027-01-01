import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { allergenWordsKey, parseAllergenText, readAllergenCell } from './allergen-words'
import { ALLERGENS } from './allergens'

/** The questions of a cell as [the words, what they most likely mean]. */
const asked = (cell: string) =>
  readAllergenCell(cell).questions.map(({ words, suggested }) => [words, suggested])
const taken = (cell: string) => readAllergenCell(cell).allergens

describe('a cell of allergens', () => {
  it('takes known words in Bulgarian and English without a question, cut as a POS text is', () => {
    const cell = 'Глутен,  МЛЯКО и яйца; Soy / Fish (сусам)\nцелина, мляко'
    expect(readAllergenCell(cell)).toStrictEqual({
      allergens: ['gluten', 'eggs', 'fish', 'soybeans', 'milk', 'celery', 'sesame'],
      questions: [],
    })
    expect(parseAllergenText(cell).allergens).toStrictEqual(taken(cell))
  })

  it('asks about an unknown word, in the person’s own letters, with what is close', () => {
    expect(asked('глутен, Млечко, xyzzy, МЛЕЧКО')).toStrictEqual([
      ['Млечко', ['milk']],
      ['xyzzy', []],
    ])
    expect(taken('глутен, Млечко')).toStrictEqual(['gluten'])
    expect(asked('сусамово')).toStrictEqual([['сусамово', ['sesame']]])
    expect(asked('sesame-oil')).toStrictEqual([['sesame-oil', ['sesame']]])
  })

  it.each(['ракия', 'месо', '7', 'ориз', 'захар', 'домати', 'вино', 'rice'])(
    'suggests nothing for "%s"',
    (word) => expect(asked(word)).toStrictEqual([[word, []]]),
  )

  it.each([
    'Без глутен',
    'gluten-free',
    'Gluten free',
    'не съдържа мляко',
    'безглутенови',
    'Без глутен и лактоза',
    'без глутен/лактоза',
    'Без глутен (пшеница)',
    'Не съдържа: глутен, мляко',
    'Не съдържа:\nглутен\nмляко',
    'не съдържа глутен, мляко и яйца',
    'gluten and lactose free',
    'Глутен: не',
    'няма мляко',
    "doesn't contain milk",
    'doesn’t contain milk',
    'nut-free',
  ])('"%s" says that something is absent: one question without a suggestion', (cell) => {
    expect(readAllergenCell(cell)).toStrictEqual({
      allergens: [],
      questions: [{ words: cell.replace(/\s+/g, ' '), suggested: [] }],
    })
  })

  it.each([
    ['може да съдържа следи от ядки', ['nuts']],
    ['Може да съдържа ядки', ['nuts']],
    ['May contain: nuts, milk', ['milk', 'nuts']],
    ['следи от ядки, соя и мляко', ['soybeans', 'milk', 'nuts']],
    ['Мляко (следи)', ['milk']],
    ['следи от млечко', ['milk']],
    ['traces of shellfish', ['crustaceans', 'molluscs']],
  ])('"%s" is about traces: one question that suggests them', (cell, suggested) => {
    expect(readAllergenCell(cell)).toStrictEqual({
      allergens: [],
      questions: [{ words: cell, suggested }],
    })
  })

  it('a sign reaches no further than the words it is said of', () => {
    expect(readAllergenCell('глутен; без лактоза; яйца')).toStrictEqual({
      allergens: ['gluten', 'eggs'],
      questions: [{ words: 'без лактоза', suggested: [] }],
    })
    expect(readAllergenCell('Без глутен, мляко')).toMatchObject({ allergens: ['milk'] })
    expect(readAllergenCell('Глутен. Може да съдържа следи от ядки. Мляко')).toStrictEqual({
      allergens: ['gluten', 'milk'],
      questions: [{ words: 'Може да съдържа следи от ядки', suggested: ['nuts'] }],
    })
    expect(readAllergenCell('Не съдържа глутен, съдържа мляко')).toStrictEqual({
      allergens: ['milk'],
      questions: [{ words: 'Не съдържа глутен', suggested: [] }],
    })
    expect(asked('без глутен и без лактоза')).toStrictEqual([
      ['без глутен', []],
      ['без лактоза', []],
    ])
  })

  it('a cell with words that name nothing and ask nothing is a question as a whole', () => {
    expect(asked('продукти')).toStrictEqual([['продукти', []]])
    expect(asked('Алергени:')).toStrictEqual([['Алергени:', []]])
    for (const empty of ['', '  ', '-', ' — ']) {
      expect(readAllergenCell(empty)).toStrictEqual({ allergens: [], questions: [] })
    }
  })

  it('loses nothing: what a POS text names or does not know is taken or asked about (property)', () => {
    const word = fc.constantFrom(
      ...['глутен', 'Мляко', 'ядки', 'shellfish', 'млечко', 'xyz', 'без', 'не', 'следи', 'free'],
      ...['може да съдържа', 'продукти', 'E221', 'gluten-free', 'Съдържа'],
    )
    const between = fc.constantFrom(' ', ', ', '; ', ': ', ' и ', '/', ' (', ') ', '. ', '\n')
    fc.assert(
      fc.property(fc.array(fc.tuple(word, between), { maxLength: 8 }), (parts) => {
        const cell = parts.flat().join('')
        const { allergens, questions } = readAllergenCell(cell)
        const pos = parseAllergenText(cell)
        // Nothing is taken that the one reader does not name.
        expect(pos.allergens).toEqual(expect.arrayContaining([...allergens]))
        const keys = questions.map(({ words }) => allergenWordsKey(words))
        expect(new Set(keys).size).toBe(keys.length)
        // What it names and is not taken stands in a question, and so does every unknown word.
        const inQuestions = keys.join(' ; ')
        for (const allergen of pos.allergens.filter((one) => !allergens.includes(one))) {
          expect(
            parseAllergenText(inQuestions.replaceAll(/без|не |free/g, '')).allergens,
          ).toContain(allergen)
        }
        for (const unknown of pos.unknown.flatMap((one) => one.split(' '))) {
          expect(inQuestions).toContain(unknown)
        }
        for (const { suggested } of questions) {
          expect(suggested.every((one) => ALLERGENS.includes(one))).toBe(true)
        }
      }),
      { numRuns: 2000 },
    )
  })
})
