import { describe, expect, it } from 'vitest'

import { legalNoticePath } from './legal-links'
import { stringsFor } from './strings'

describe('the links to Restro’s notice and terms (#812)', () => {
  it('is Bulgarian by default and English with ?lang=en, and carries nothing else', () => {
    expect(legalNoticePath('privacy', 'bg_BG')).toBe('/legal/privacy')
    expect(legalNoticePath('terms', 'bg_BG')).toBe('/legal/terms')
    expect(legalNoticePath('privacy', 'en_US')).toBe('/legal/privacy?lang=en')
    expect(legalNoticePath('terms', 'en_US')).toBe('/legal/terms?lang=en')
  })

  it('has the link words in both languages, with typographic apostrophes', () => {
    for (const locale of ['bg_BG', 'en_US'] as const) {
      const words = stringsFor(locale).legal
      for (const word of [words.privacy, words.terms, words.venuePrivacy]) {
        expect(word.length).toBeGreaterThan(0)
        expect(word).not.toContain("'")
      }
    }
    expect(stringsFor('en_US').legal.venuePrivacy).toBe('Venue’s privacy notice')
  })
})
