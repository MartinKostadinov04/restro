import { describe, expect, it } from 'vitest'

import { type NameFacts, namedForGuests, nameHint } from './name-hint'

const facts = (more: Partial<NameFacts> = {}): NameFacts => ({
  own: '',
  till: null,
  nameFromTill: false,
  changed: false,
  guests: null,
  ...more,
})

describe('the one hint under a name (#1370)', () => {
  it.each<[string, Partial<NameFacts>, ReturnType<typeof nameHint>]>([
    [
      '1 the POS changed the name',
      { own: 'Ours', till: 'Theirs', changed: true },
      { kind: 'changed', till: 'Theirs' },
    ],
    ['2 the field is empty', { till: 'Cola' }, { kind: 'emptyFromTill', till: 'Cola' }],
    [
      '3 the POS has no guest name',
      { till: 'COLA 250', nameFromTill: true },
      { kind: 'noGuestName', till: 'COLA 250' },
    ],
    ['4 our own name', { own: 'Ours', till: 'Cola' }, { kind: 'tillName', till: 'Cola' }],
    ['5 nothing written here', { guests: 'Кола' }, { kind: 'guestsSee', text: 'Кола' }],
    // Every two that could both hold: the earlier one is said.
    ['1 over 2', { till: 'Theirs', changed: true }, { kind: 'changed', till: 'Theirs' }],
    [
      '1 over 3',
      { till: 'Theirs', changed: true, nameFromTill: true },
      { kind: 'changed', till: 'Theirs' },
    ],
    [
      '1 over 4',
      { own: 'Ours', till: 'Theirs', changed: true },
      { kind: 'changed', till: 'Theirs' },
    ],
    [
      '1 over 5',
      { till: 'Theirs', changed: true, guests: 'Theirs' },
      { kind: 'changed', till: 'Theirs' },
    ],
    ['2 over 5', { till: 'Cola', guests: 'Cola' }, { kind: 'emptyFromTill', till: 'Cola' }],
    [
      '3 over 5',
      { till: 'COLA', nameFromTill: true, guests: 'COLA' },
      { kind: 'noGuestName', till: 'COLA' },
    ],
    [
      '4 with a POS name of no guest name',
      { own: 'Ours', till: 'COLA', nameFromTill: true },
      {
        kind: 'tillName',
        till: 'COLA',
      },
    ],
  ])('%s', (_, given, hint) => {
    expect(nameHint(facts(given))).toEqual(hint)
  })

  it.each<[string, Partial<NameFacts>]>([
    ['our own name is the POS’s word for word', { own: 'Cola', till: 'Cola' }],
    ['our own name in a language the POS does not write', { own: 'Ours' }],
    ['nothing anywhere', {}],
  ])('says nothing: %s', (_, given) => {
    expect(nameHint(facts(given))).toBeNull()
  })

  it('treats spaces alone as an empty field', () => {
    expect(nameHint(facts({ own: '  ', till: 'Cola' }))?.kind).toBe('emptyFromTill')
  })
})

describe('what guests in a language see', () => {
  it('is the main language’s text, ours over the POS’s, when the language has none', () => {
    expect(
      namedForGuests('de_DE', 'bg_BG', ['bg_BG', 'de_DE'], { bg_BG: 'Наше' }, { bg_BG: 'Тяхно' }),
    ).toBe('Наше')
    expect(namedForGuests('de_DE', 'bg_BG', ['bg_BG', 'de_DE'], {}, { bg_BG: 'Тяхно' })).toBe(
      'Тяхно',
    )
  })

  it('is null when there is no text at all', () => {
    expect(namedForGuests('de_DE', 'bg_BG', ['bg_BG', 'de_DE'], {}, {})).toBeNull()
  })
})
