import { describe, expect, it } from 'vitest'

import { COMMON_HEADINGS, commonHeadingIn, commonHeadingKey } from './common-headings'
import { LOCALES } from './locales'
import { MAX_HEADING_LENGTH } from './option-headings'

describe('the common headings', () => {
  it('each have a text in every language', () => {
    for (const { text } of COMMON_HEADINGS) {
      for (const locale of LOCALES) {
        expect(text[locale].trim()).toBe(text[locale])
        expect(text[locale].length).toBeGreaterThan(0)
        expect(text[locale].length).toBeLessThanOrEqual(MAX_HEADING_LENGTH)
      }
    }
  })

  it('are never two headings by one word', () => {
    const keys = COMMON_HEADINGS.flatMap(({ text, also }) => [
      ...new Set([text.bg_BG, text.en_US, ...(also ?? [])].map(commonHeadingKey)),
    ])
    expect(new Set(keys).size).toBe(keys.length)
  })

  it.each([
    'Размер',
    'РАЗМЕР',
    ' размер : ',
    'Раз\u00ADмер\u200B',
    // The Latin letters that look the same.
    'Pазмеp',
    'Size',
  ])('finds %j', (words) => {
    expect(commonHeadingIn(words, 'de_DE')).toBe('Größe')
  })

  it('takes more spaces between two words for one', () => {
    expect(commonHeadingIn('РАЗМЕР  НА\u00A0порцията', 'en_US')).toBe('Portion size')
  })

  it.each(['Размер на чашата', 'Размер и добавки', 'Разм', 'Добавки 2', '', ' : '])(
    'does not know %j',
    (words) => {
      expect(commonHeadingIn(words, 'en_US')).toBeUndefined()
    },
  )
})
