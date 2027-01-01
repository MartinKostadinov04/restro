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
    'лишен от глутен, мляко',
    'лишени от: глутен, мляко',
    'отсъстват: глутен, мляко',
    'глутен, мляко: отсъства',
    'Milk, nuts: absent',
    'lacking gluten, milk',
    'всичко с изключение на глутен, мляко',
    'w/о ядки',
    'w/out nuts',
    'н/a глутен, мляко',
    'n/а: gluten, milk',
    'изкл. глутен',
    'искл. мляко, ядки',
    'excl. nuts',
    'Липса на глутен',
    'кроме глутен, мляко',
    'nuts: missing',
    'milk and nuts omitted',
    'глутен (-), мляко (+)',
    'milk (+), gluten (-)',
    'глутен -, мляко +',
    '-глутен, +мляко',
    'глутен: -, мляко: +',
    'ядки,0%',
    'ядки, 0 %',
    'глутен, мляко -',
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

  it('a dash beside a plus may be a minus', () => {
    expect(readAllergenCell('nuts + milk - eggs')).toStrictEqual({
      allergens: [],
      questions: [
        { words: 'nuts', suggested: ['nuts'] },
        { words: 'milk - eggs', suggested: [] },
      ],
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

  it.each([
    ['xyzzy мляко, яйца', [['xyzzy мляко, яйца', ['eggs', 'milk']]]],
    ['xyzzy: eggs, milk', [['xyzzy: eggs, milk', ['eggs', 'milk']]]],
    ['w.o. nuts, milk', [['w.o. nuts, milk', ['milk', 'nuts']]]],
    ['б.о. глутен', [['б.о. глутен', ['gluten']]]],
    ['б.о.глутен, мляко', [['б.о.глутен, мляко', ['gluten', 'milk']]]],
    ['xyz. мляко', [['xyz. мляко', ['milk']]]],
    ['xyzzy:\nглутен\nмляко', [['xyzzy: глутен мляко', ['gluten', 'milk']]]],
    ['глутен, мляко: xyzzy', [['глутен, мляко: xyzzy', ['gluten', 'milk']]]],
    ['глутен, мляко (xyzzy)', [['глутен, мляко (xyzzy)', ['gluten', 'milk']]]],
    [
      'nuts xyzzy; milk',
      [
        ['nuts xyzzy', ['nuts']],
        ['milk', ['milk']],
      ],
    ],
  ])('"%s": an unknown word said of an allergen makes the whole cell ask', (cell, questions) => {
    expect(taken(cell)).toEqual([])
    expect(asked(cell)).toStrictEqual(questions)
  })

  it('an unknown word of its own is asked about by itself, and the rest is taken', () => {
    expect(readAllergenCell('подправки, мляко, яйца')).toStrictEqual({
      allergens: ['eggs', 'milk'],
      questions: [{ words: 'подправки', suggested: [] }],
    })
  })

  it('a full stop after a longer word, or a known one, ends the piece', () => {
    expect(readAllergenCell('Подправки. Соя. Мляко')).toStrictEqual({
      allergens: ['soybeans', 'milk'],
      questions: [{ words: 'Подправки', suggested: [] }],
    })
  })

  it('a word that describes an allergen is taken with it, or asked about (property)', () => {
    const describes = fc.constantFrom(
      ...['прясно', 'краве', 'козе', 'овче', 'биволско', 'fresh', 'cow', 'cows', 'cow’s'],
      ...["cow's", 'goat', 'goats', "goat's", 'sheep', "sheep's", 'buffalo'],
    )
    const allergen = fc.constantFrom(...ALLERGENS)
    const between = fc.constantFrom(
      ' ',
      ' и ',
      '/',
      ' & ',
      ', ',
      '; ',
      ': ',
      ' (',
      '. ',
      '\n',
      ' - ',
    )
    const names = Object.fromEntries(
      ALLERGENS.map((code) => [code, code === 'sulphites' ? 'E220' : code]),
    )
    fc.assert(
      fc.property(describes, allergen, between, fc.boolean(), (word, code, by, first) => {
        const cell = first ? `${word}${by}${names[code]}` : `${names[code]}${by}${word}`
        const { allergens, questions } = readAllergenCell(cell)
        const seen = questions.some(({ words }) => words.includes(word))
        expect(allergens.includes('milk') || seen, cell).toBe(true)
        // Nor is the allergen beside it lost.
        expect(parseAllergenText(names[code] ?? '').allergens).toEqual([code])
        const kept = questions.some(({ words }) => words.includes(names[code] ?? ''))
        expect(allergens.includes(code) || kept, cell).toBe(true)
      }),
      { numRuns: 3000 },
    )
  })

  it.each(['краве и яйца', 'козе/ядки', 'goat & eggs', 'fresh eggs', 'овче яйца, соя'])(
    '"%s": an animal without its milk is an unknown word',
    (cell) => {
      const { questions } = readAllergenCell(cell)
      expect(questions).toHaveLength(1)
      expect(questions[0]?.words).toBe(cell)
    },
  )

  it('a harmless word asks nothing beside an allergen, and is not lost when it stands alone', () => {
    const cell = 'Съдържа: прясно краве мляко, козе/овче мляко; Cow’s milk'
    expect(readAllergenCell(cell)).toStrictEqual({ allergens: ['milk'], questions: [] })
    expect(readAllergenCell('краве, яйца')).toStrictEqual({
      allergens: ['eggs'],
      questions: [{ words: 'краве', suggested: [] }],
    })
  })

  it('a dash before a word or inside one is no minus while there is no plus', () => {
    for (const cell of ['- глутен\n- мляко', '– глутен, – мляко', 'глутен - мляко']) {
      expect(readAllergenCell(cell)).toStrictEqual({ allergens: ['gluten', 'milk'], questions: [] })
    }
  })

  const known = fc.constantFrom(
    ...['глутен', 'Мляко', 'ядки', 'Яйца', 'соя', 'milk', 'Nuts', 'sesame', 'shellfish', 'E221'],
  )
  const separator = fc.constantFrom(', ', '; ', ',', ';', ' и ', ' and ', '/', ' + ', '. ', '\n')

  it('an unknown word beside an allergen, wherever it stands, takes nothing (property)', () => {
    const list = fc.array(fc.tuple(known, separator), { maxLength: 4 })
    const stranger = fc
      .stringMatching(/^[а-яa-z]{2,10}$/)
      .filter((word) => parseAllergenText(word).unknown.length > 0)
      .filter((word) => !/^(?:прясн|пресн|пресен|краве|козе|овче|fresh|cow|goat|sheep)/.test(word))
      // These say "traces", which the cell asks about in a question of their own.
      .filter((word) => !/^(?:следи|могат|възможн|евентуал|might|possibl)/.test(word))
    const beside = fc.tuple(known, stranger, fc.constantFrom(' ', ': ', ':', ' (', ' - '))
    fc.assert(
      fc.property(
        list,
        beside,
        fc.boolean(),
        separator,
        list,
        (before, pair, first, next, after) => {
          const [allergen, word, between] = pair
          const piece = first ? word + between + allergen : allergen + between + word
          const cell = [...before.flat(), piece, next, ...after.flat()].join('')
          expect(readAllergenCell(cell).allergens, cell).toEqual([])
          expect(readAllergenCell(cell).questions.length).toBeGreaterThan(0)
        },
      ),
      { numRuns: 3000 },
    )
  })

  it('a list of known allergens with harmless words beside them never asks (property)', () => {
    // Each with the milk it describes.
    const part = fc.oneof(
      known,
      fc.constantFrom('прясно мляко', 'Краве мляко', 'козе/овче мляко', 'fresh cow’s milk'),
      fc.constantFrom('goat milk', 'мляко (краве)', 'пшенично', 'биволско мляко и яйца'),
    )
    const heading = fc.constantFrom(
      ...['', 'Съдържа: ', 'съдържа ', 'Алергени: ', 'Алергени:\n', 'Contains ', 'Allergens: '],
    )
    const list = fc.array(fc.tuple(part, separator), { minLength: 1, maxLength: 8 })
    fc.assert(
      fc.property(heading, list, (head, parts) => {
        const cell = head + parts.flat().join('')
        expect(readAllergenCell(cell)).toStrictEqual({
          allergens: parseAllergenText(cell).allergens,
          questions: [],
        })
      }),
      { numRuns: 3000 },
    )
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
