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
    'gluten, dairy and nut free',
    'глутен, мляко и ядки – без',
    'Глутен и мляко: не',
    'Gluten and milk: no',
    'free from gluten, milk, nuts',
    'без глутен, мляко, ядки',
    'w/o nuts',
    'w/o ядки',
    '0% лактоза',
    '0% lactose',
    'мляко 0,0 %',
    'eggs ❌',
    'Мляко: -',
    // A Latin "e" and "o", a Cyrillic "е" and "о".
    'бeз глутен',
    'Мляко: нe',
    'frее from gluten',
    'nо milk',
    'sans gluten',
    'безе, мляко',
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

  it('beside words of absence nothing is taken: the other parts come with a suggestion', () => {
    expect(readAllergenCell('глутен; без лактоза; яйца')).toStrictEqual({
      allergens: [],
      questions: [
        { words: 'глутен', suggested: ['gluten'] },
        { words: 'без лактоза', suggested: [] },
        { words: 'яйца', suggested: ['eggs'] },
      ],
    })
    expect(asked('milk, eggs, without nuts, soy')).toStrictEqual([
      ['milk, eggs', ['eggs', 'milk']],
      ['without nuts, soy', []],
    ])
    expect(asked('Не съдържа глутен, съдържа мляко')).toStrictEqual([
      ['Не съдържа глутен, съдържа мляко', []],
    ])
    expect(asked('глутен; мляко; няма')).toStrictEqual([['глутен; мляко; няма', []]])
    expect(asked('без глутен и без лактоза')).toStrictEqual([['без глутен и без лактоза', []]])
  })

  it('an unknown word beside a known allergen is asked about with it', () => {
    expect(readAllergenCell('xyzzy мляко, яйца')).toStrictEqual({
      allergens: ['eggs'],
      questions: [{ words: 'xyzzy мляко', suggested: ['milk'] }],
    })
    expect(readAllergenCell('nuts xyzzy; milk')).toStrictEqual({
      allergens: ['milk'],
      questions: [{ words: 'nuts xyzzy', suggested: ['nuts'] }],
    })
  })

  it('a cell with a word of absence never gives an allergen by itself (property)', () => {
    const absent = fc.constantFrom(
      ...['без', 'не', 'няма', 'НЕ СЪДЪРЖА', 'бeз', 'нe', 'безглутенов', 'w/o', '0%', 'free'],
      ...['no', 'nо', 'without', 'free from', 'gluten-free', 'dairy–free', 'none', '❌'],
    )
    const other = fc.constantFrom(
      ...['глутен', 'Мляко', 'ядки', 'milk', 'shellfish', 'xyz', 'следи', 'Съдържа', 'E221'],
    )
    const between = fc.constantFrom(' ', ', ', '; ', ': ', ' и ', '/', ' (', ') ', '. ', '\n')
    const parts = fc.array(fc.tuple(other, between), { maxLength: 5 })
    fc.assert(
      fc.property(parts, absent, between, parts, (before, word, next, after) => {
        const cell = [...before.flat(), word, next, ...after.flat()].join('')
        expect(readAllergenCell(cell).allergens).toEqual([])
        expect(readAllergenCell(cell).questions.length).toBeGreaterThan(0)
      }),
      { numRuns: 3000 },
    )
  })

  it('traces reach no further than the words they are said of', () => {
    expect(readAllergenCell('Глутен. Може да съдържа следи от ядки. Мляко')).toStrictEqual({
      allergens: ['gluten', 'milk'],
      questions: [{ words: 'Може да съдържа следи от ядки', suggested: ['nuts'] }],
    })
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
            parseAllergenText(inQuestions.replaceAll(/без|free|(?<!\p{L})не(?!\p{L})/gu, ''))
              .allergens,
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
