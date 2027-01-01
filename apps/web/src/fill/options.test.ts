// The names of options in a cell (D220). Everything here is made up (D190).
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type FillDraft, leaveOptions, nameOption, optionsLeft, withOptions } from './draft'
import { namesIn, optionsIn, printOptions, readNames, sameOptions, writeNames } from './options'
import { FILL_LIMITS, type FillListItem, type FillListOption } from './rows'

describe('a cell of names', () => {
  it('is split at a semicolon only', () => {
    expect(readNames('0,5 L; 1,0 L')).toEqual(['0,5 L', '1,0 L'])
    expect(readNames('Small/Large, with ice\nor not')).toEqual(['Small/Large, with ice or not'])
  })

  it('is split at a Greek question mark too, which is a semicolon to a computer', () => {
    expect(readNames('a\u037eb')).toEqual(['a', 'b'])
    expect(printOptions(['a\u037eb', 'c'])).toBe('a,b; c')
    expect(sameOptions('a,b\u037e c', ['a\u037eb', 'c'])).toBe(true)
  })

  it('keeps an empty place between two names, and none at the end', () => {
    expect(readNames('; Large ;;')).toEqual(['', 'Large'])
    expect(readNames(' ; \u200b ;')).toEqual([])
    expect(readNames(undefined)).toEqual([])
  })

  it('reads hidden characters, double spaces and a letter in two parts as the plain name', () => {
    expect(readNames('\ufeffМалка\u00a0  чаша\u00ad; Cafe\u0301')).toEqual(['Малка чаша', 'Café'])
    // Cyrillic stays Cyrillic: the name is what a guest reads.
    expect(readNames('САЛАТА; CAЛATA')).toEqual(['САЛАТА', 'CAЛATA'])
  })

  it('that Restro wrote reads back in the same places', () => {
    const name = fc.option(fc.string({ maxLength: 12 }), { nil: undefined })
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 12 }), (names) => {
        const cell = writeNames(names)
        if (cell === undefined) return
        // Given back untouched it asks nothing, and every option gets its own name again.
        const options = names.map((name) => ({ groupId: 'nd_size', name }))
        const read = namesIn(cell, options, cell)
        expect(read).toMatchObject({ kind: 'placed', names: { length: names.length } })
        expect(writeNames(read.names)).toBe(cell)
      }),
    )
  })

  const sizes = (...names: string[]) => names.map((name) => ({ groupId: 'nd_size', name }))

  it('with fewer names than options asks, whatever stands after the last one', () => {
    const three = sizes('Малка', 'Голяма', 'Огромна')
    for (const cell of ['Small; Huge', 'Small; Huge;', 'Small; Huge; ;', 'Small; Huge;\u200b']) {
      expect(namesIn(cell, three, undefined), cell).toMatchObject({
        kind: 'differs',
        names: ['Small', 'Huge'],
      })
      expect(namesIn(cell, three, 'Small; ;'), cell).toMatchObject({ kind: 'differs' })
    }
    expect(namesIn('Small; ; Huge', three, undefined).kind).toBe('placed')
  })

  it('goes in order only with as many names and places between them as options', () => {
    const piece = fc.constantFrom('', ' ', 'a', 'b', 'c')
    const cells = fc.array(piece, { maxLength: 6 }).map((pieces) => pieces.join(';'))
    fc.assert(
      fc.property(cells, cells, fc.integer({ min: 1, max: 5 }), (cell, held, count) => {
        const options = sizes(...Array.from({ length: count }, (_, at) => `№ ${at}`))
        const pieces = cell.replace(/[;\s]+$/u, '').split(';').length
        const untouched = String(readNames(cell)) === String(readNames(held))
        const { kind } = namesIn(cell, options, held)
        if (!untouched && pieces !== count) expect(kind).toBe('differs')
      }),
    )
  })

  it('asks where two groups have the same options, and it names them differently', () => {
    const two = [
      ...sizes('Със', 'Без'),
      { groupId: 'nd_ice', name: 'със' },
      { groupId: 'nd_ice', name: 'Без' },
    ]
    // The groups may have changed places since, and nothing would show it.
    expect(namesIn('With sauce; None; With ice; None', two, undefined).kind).toBe('differs')
    expect(namesIn('With; None; With; None', two, undefined).kind).toBe('placed')
    const held = 'With sauce; None; With ice; None'
    expect(namesIn(held, two, held).kind).toBe('placed')
    const other = [...two.slice(0, 3), { groupId: 'nd_ice', name: 'Малко' }]
    expect(namesIn('With sauce; None; With ice; Some', other, undefined).kind).toBe('placed')
  })

  it('is not written at all when a name has a semicolon in it, or none has a name', () => {
    expect(writeNames(['Small; cold', 'Large'])).toBeUndefined()
    expect(writeNames(['', undefined])).toBeUndefined()
  })
})

describe('the options a list was printed with', () => {
  const now = ['Малка', 'Средна; 0,5 л', undefined, 'Голяма']

  it('are the same while each is in its place and called as it was', () => {
    const name = fc.option(fc.string({ maxLength: 12 }), { nil: undefined })
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 8 }), (names) => {
        expect(sameOptions(printOptions(names), names)).toBe(true)
      }),
    )
  })

  it('are still the same when a spreadsheet changed only spaces, capitals or hidden characters', () => {
    for (const cell of [
      'малка;СРЕДНА, 0,5 Л;;голяма',
      '  Малка ;  Средна,  0,5\u00a0л ; ;\nГоляма\u200b ',
    ]) {
      expect(sameOptions(cell, now), cell).toBe(true)
    }
  })

  it.each([
    ['put in another order', 'Голяма; Средна, 0,5 л; ; Малка'],
    ['renamed', 'Малка; Средна, 0,4 л; ; Голяма'],
    ['replaced', 'Малка; Средна, 0,5 л; ; Огромна'],
    ['given a name', 'Малка; Средна, 0,5 л; Друга; Голяма'],
    ['added to', 'Малка; Средна, 0,5 л; Голяма'],
    ['made fewer', 'Малка; Средна, 0,5 л; ; Голяма; Огромна'],
    ['not in the cell any more', ''],
  ])('are others when they were %s', (_, cell) => {
    expect(sameOptions(cell, now)).toBe(false)
  })
})

describe('the items whose numbers differ', () => {
  const option = (id: string): FillListOption => ({ id, groupId: 'nd_size', name: id })
  const tea: FillListItem = {
    code: 'nd_tea',
    name: 'Tea',
    names: [],
    sections: [],
    picture_now: false,
    option_list: [option('nd_s'), option('nd_m'), option('nd_l')],
    'options.en_US': 'Small',
  }
  const list = { items: [tea], languages: ['bg_BG', 'en_US'] as const }
  const asked = (cells: object, may = () => true) =>
    optionsIn([{ itemId: 'nd_tea', cells }], list, may)

  it('are those alone: not equal numbers, an untouched cell, or one nobody may fill in', () => {
    expect(asked({ 'options.en_US': 'S; M; L' })).toEqual([])
    expect(asked({ 'options.en_US': 'Small' })).toEqual([])
    expect(asked({ 'options.bg_BG': 'Малка' }, () => false)).toEqual([])
    expect(asked({ 'options.de_DE': 'Klein' })).toEqual([])
    const many = Array.from({ length: FILL_LIMITS.options + 1 }, (_, at) => option(`nd_${at}`))
    const row = { itemId: 'nd_tea', cells: { 'options.en_US': 'S' } }
    const huge = { ...list, items: [{ ...tea, option_list: many }] }
    // More options than an answer can be about: the preview says so instead.
    expect(optionsIn([row], huge, () => true)).toEqual([])
    expect(asked({ 'options.bg_BG': 'Малка', 'options.en_US': 'S;; M; L' })).toMatchObject([
      {
        itemId: 'nd_tea',
        questions: [
          { language: 'bg_BG', names: ['Малка'], places: 1 },
          { language: 'en_US', names: ['S', 'M', 'L'], places: 4 },
        ],
      },
    ])
  })

  it('are also those whose options are others than the file was made with, in equal numbers', () => {
    const printed = (optionsNow: string, cells: object) =>
      optionsIn([{ itemId: 'nd_tea', cells, optionsNow }], list, () => true)
    const names = { 'options.en_US': 'S; M; L' }
    expect(printed('ND_S;nd_m ; nd_l', names)).toEqual([])
    for (const others of ['nd_m; nd_s; nd_l', 'nd_s; nd_m; nd_xl', '']) {
      expect(printed(others, names)).toMatchObject([
        { questions: [{ names: ['S', 'M', 'L'], places: 3 }] },
      ])
      // What Restro has today changes nothing, so nobody is asked about it.
      expect(printed(others, { 'options.en_US': 'Small' })).toEqual([])
    }
  })

  it('wait until every name has its option, every option its answer, or the item is left', () => {
    const items = asked({ 'options.bg_BG': 'Малка; Голяма' })
    const [item] = items
    const question = item?.questions[0]
    if (item === undefined || question === undefined) throw new Error('no question')
    const rows = [{ itemId: 'nd_tea', cells: {}, replace: true as const }]
    // Only the answers of the draft are read here.
    const empty = { options: { said: new Map(), left: new Set() } } as unknown as FillDraft
    const say = (draft: FillDraft, id: string, name: number | null) =>
      nameOption(draft, 'nd_tea', question.key, id, name)
    const sentOf = (draft: FillDraft) => withOptions(rows, items, draft.options)[0]?.matched
    const left = (draft: FillDraft) => optionsLeft(items, draft.options)

    expect(left(empty)).toBe(1)
    expect(sentOf(empty)).toEqual([])
    const one = say(empty, 'nd_s', 0)
    expect(left(one)).toBe(1)
    // The name of another option leaves that one, which waits again.
    const moved = say(one, 'nd_l', 0)
    expect(left(moved)).toBe(1)
    const both = say(moved, 'nd_s', 1)
    expect(left(both)).toBe(0)
    expect(sentOf(both)).toEqual([
      {
        language: 'bg_BG',
        options: [
          { id: 'nd_s', name: 1 },
          { id: 'nd_m', name: null },
          { id: 'nd_l', name: 0 },
        ],
      },
    ])
    const none = ['nd_s', 'nd_m', 'nd_l'].reduce((draft, id) => say(draft, id, null), empty)
    expect(left(none)).toBe(0)
    const alone = leaveOptions(both, item)
    expect(left(alone)).toBe(0)
    expect(sentOf(alone)).toBe('leave')
    // A name chosen after that is an answer again.
    expect(left(say(alone, 'nd_s', 0))).toBe(1)
  })
})
