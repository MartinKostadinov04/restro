import { describe, expect, it } from 'vitest'

import { overrideBasis } from './override-basis'

describe('overrideBasis: the till value an override was last checked against (#1378)', () => {
  const text = { type: 'localized_text' } as const
  const stored = { bg_BG: 'Вино', en_US: 'Wine' }
  const seen = { bg_BG: 'Вино на чаша', en_US: 'Wine by the glass' }

  it('moves for the languages changed, and for no other', () => {
    expect(overrideBasis({ ...text, stored, seen, locales: ['en_US'] })).toEqual({
      bg_BG: 'Вино',
      en_US: 'Wine by the glass',
    })
    expect(overrideBasis({ ...text, stored, seen, locales: ['bg_BG', 'en_US'] })).toEqual(seen)
    expect(overrideBasis({ ...text, stored, seen, locales: [] })).toEqual(stored)
  })

  it('holds nothing in a language changed that the till has not, or no longer', () => {
    const { en_US: _gone, ...bulgarian } = seen
    expect(overrideBasis({ ...text, stored, seen: bulgarian, locales: ['en_US'] })).toEqual({
      bg_BG: 'Вино',
    })
    expect(overrideBasis({ ...text, stored, seen, locales: ['de_DE'] })).toEqual(stored)
  })

  it('knows only the languages changed when the stored one is unknown', () => {
    expect(overrideBasis({ ...text, stored: null, seen, locales: ['en_US'] })).toEqual({
      en_US: 'Wine by the glass',
    })
  })

  it('is the whole value seen for a first override and for a save that settles the field', () => {
    expect(overrideBasis({ ...text, stored: undefined, seen, locales: ['en_US'] })).toEqual(seen)
    expect(overrideBasis({ ...text, stored, seen, locales: undefined })).toEqual(seen)
  })

  it('has no languages to tell apart in a field without them', () => {
    const [was, now] = [
      { value: 330, unit: 'ml' },
      { value: 400, unit: 'ml' },
    ]
    const portion = { type: 'measurement', stored: was, seen: now } as const
    expect(overrideBasis({ ...portion, locales: ['en_US'] })).toEqual(now)
    expect(overrideBasis({ ...portion, locales: [] })).toEqual(was)
  })
})
