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

  it('names the venue by its public code on the privacy notice only, and nothing else (#1136)', () => {
    expect(legalNoticePath('privacy', 'bg_BG', 'abc123def456')).toBe(
      '/legal/privacy?venue=abc123def456',
    )
    expect(legalNoticePath('privacy', 'en_US', 'abc123def456')).toBe(
      '/legal/privacy?venue=abc123def456&lang=en',
    )
    expect(legalNoticePath('terms', 'en_US', 'abc123def456')).toBe('/legal/terms?lang=en')
    // Anything that is not a public code (a `vn_` id, a table code, an address) is left out.
    for (const bad of ['vn_123', 'ABC123DEF456', 'abc123def45', 'https://x.bg', '', null]) {
      expect(legalNoticePath('privacy', 'bg_BG', bad)).toBe('/legal/privacy')
    }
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
