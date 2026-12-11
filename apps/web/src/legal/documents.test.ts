import { describe, expect, it } from 'vitest'

import {
  fillProvider,
  isDraft,
  legalDate,
  legalDocument,
  legalLangOf,
  OPEN_POINT,
  openPointsOf,
  textsOf,
} from './documents'
import { LEGAL_DOCUMENTS, LEGAL_LANGS } from './types'

const KINDS = (points: readonly string[]) =>
  points.map((point) => /^\[(\w+)/.exec(point)?.[1]).sort()

describe('Restro’s guest documents (#812)', () => {
  for (const id of LEGAL_DOCUMENTS) {
    describe(id, () => {
      const bg = legalDocument(id, 'bg')
      const en = legalDocument(id, 'en')

      it('has the same sections, in the same order, in both languages', () => {
        expect(bg.sections.map((section) => section.id)).toEqual(
          en.sections.map((section) => section.id),
        )
        expect(new Set(bg.sections.map((section) => section.id)).size).toBe(bg.sections.length)
      })

      it('has the same shape in both languages: blocks, list lengths and open points', () => {
        for (const [index, section] of bg.sections.entries()) {
          const other = en.sections[index]
          expect(other, section.id).toBeDefined()
          expect(
            section.blocks.map((block) => block.kind),
            section.id,
          ).toEqual(other?.blocks.map((block) => block.kind))
          expect(
            section.blocks.map((block) => (block.kind === 'list' ? block.items.length : 1)),
            section.id,
          ).toEqual(other?.blocks.map((block) => (block.kind === 'list' ? block.items.length : 1)))
          expect(section.open, section.id).toBe(other?.open)
          expect(KINDS(openPointsOf(section)), section.id).toEqual(
            KINDS(other === undefined ? [] : openPointsOf(other)),
          )
        }
        expect(bg.version).toBe(en.version)
        expect(bg.date).toBe(en.date)
      })

      it('lets no open point sit in a section that does not say it has one', () => {
        for (const document of [bg, en]) {
          for (const section of document.sections) {
            const points = openPointsOf(section)
            expect(
              points.length > 0,
              `${document.lang} ${section.id}: ${section.open === true ? 'says open with no marker' : 'has a marker and is not open'}`,
            ).toBe(section.open === true)
          }
        }
      })

      it('keeps markers out of everything but the sections’ blocks', () => {
        for (const document of [bg, en]) {
          for (const text of [document.title, document.intro]) {
            expect(text.match(OPEN_POINT)).toBeNull()
          }
          for (const section of document.sections) {
            expect(section.heading.match(OPEN_POINT)).toBeNull()
          }
        }
      })

      it('shows a version and a date, and says it is a draft while a point is open', () => {
        for (const document of [bg, en]) {
          expect(document.version).toMatch(/^\d+\.\d+$/)
          expect(document.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
          expect(isDraft(document)).toBe(document.sections.some((section) => section.open === true))
        }
      })

      it('names the payment provider only through {provider}', () => {
        for (const document of [bg, en]) {
          for (const text of textsOf(document)) {
            const filled = fillProvider(text, document.lang, ['Acme Pay'])
            expect(filled).not.toContain('{')
            expect(filled).not.toContain('}')
          }
        }
        expect(fillProvider('by {provider}', 'en', [])).toBe('by the payment provider')
        expect(fillProvider('от {provider}', 'bg', [])).toBe('от доставчикът на плащания')
      })

      it('follows the words rules: no “round”, no “кръг”, typographic apostrophes', () => {
        for (const document of [bg, en]) {
          for (const text of textsOf(document)) {
            expect(text, text).not.toMatch(/\bround/i)
            expect(text, text).not.toMatch(/кръг/i)
            expect(text, text).not.toContain("'")
          }
        }
      })
    })
  }

  it('covers what the research and D119 list for the privacy notice', () => {
    const ids = legalDocument('privacy', 'en').sections.map((section) => section.id)
    for (const required of [
      'who', // each party and its role, the joint arrangement and a contact
      'location', // consent as the basis, nothing stored, how to stop, the alternatives
      'bot-check', // the robot check and Cloudflare’s role
      'payments', // the payment provider
      'orders', // orders and order notes, with their periods
      'songs',
      'bookings',
      'rights', // the rights, withdrawal and the complaint to КЗЛД
    ]) {
      expect(ids).toContain(required)
    }
    const text = textsOf(legalDocument('privacy', 'en')).join('\n')
    expect(text).toContain('31 days')
    expect(text).toContain('18 months')
    expect(text).toContain('kzld@cpdp.bg')
  })

  it('reads the language from the address like the guest pages do', () => {
    expect(legalLangOf(undefined)).toBe('bg')
    expect(legalLangOf('en')).toBe('en')
    expect(legalLangOf(['en', 'bg'])).toBe('en')
    expect(legalLangOf('fr')).toBe('bg')
    expect(LEGAL_LANGS).toEqual(['bg', 'en'])
  })

  it('writes a date as the language does', () => {
    expect(legalDate('2026-12-11', 'bg')).toBe('11.12.2026')
    expect(legalDate('2026-12-11', 'en')).toBe('11 December 2026')
  })
})
