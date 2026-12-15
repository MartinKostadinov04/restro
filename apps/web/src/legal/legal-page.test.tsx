// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { realProviderLabels } from '@/connectors/providers'
import { legalChrome, legalDate, legalDocument } from './documents'
import { LegalPage } from './legal-page'
import { LEGAL_DOCUMENTS, LEGAL_LANGS } from './types'

afterEach(cleanup)

describe('LegalPage (#812)', () => {
  for (const id of LEGAL_DOCUMENTS) {
    for (const lang of LEGAL_LANGS) {
      it(`draws the ${id} in ${lang}: title, version and date, every section`, () => {
        const document = legalDocument(id, lang)
        const { container } = render(<LegalPage id={id} lang={lang} />)
        expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(document.title)
        const chrome = legalChrome(lang)
        expect(container.textContent).toContain(
          `${chrome.versionLabel} ${document.version} · ${chrome.dateLabel} ${legalDate(document.date, lang)}`,
        )
        for (const section of document.sections) {
          const drawn = container.querySelector(`section#${section.id}`)
          expect(drawn, section.id).not.toBeNull()
          expect(within(drawn as HTMLElement).getByRole('heading', { level: 2 }).textContent).toBe(
            section.heading,
          )
        }
        expect(container.firstElementChild?.getAttribute('lang')).toBe(lang)
        expect(container.textContent).not.toContain('{provider}')
      })
    }
  }

  it('says it is a draft while a point is open, and shows the open points as written', () => {
    const { container } = render(<LegalPage id="privacy" lang="en" />)
    expect(container.querySelector('[data-legal="draft"]')).not.toBeNull()
    expect(container.textContent).toContain('[MARTIN:')
    expect(container.textContent).toContain('[LAWYER:')
  })

  it('names the real payment provider in the pay sections, taken from the connectors', () => {
    const names = realProviderLabels()
    expect(names.length).toBeGreaterThan(0)
    const { container } = render(<LegalPage id="terms" lang="en" />)
    for (const name of names) expect(container.textContent).toContain(name)
    expect(names).not.toContain('Test card payments')
  })

  it('links the other document and the other language', () => {
    render(<LegalPage id="privacy" lang="bg" />)
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(links).toContain('/legal/terms')
    expect(links).toContain('/legal/privacy?lang=en')
    render(<LegalPage id="terms" lang="en" />)
    const english = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(english).toContain('/legal/privacy?lang=en')
    expect(english).toContain('/legal/terms')
  })

  it('starts the privacy notice with a line linking the venue’s own notice, when given one (#1136)', () => {
    const notice = { name: 'Club Night', url: 'https://club.example/privacy' }
    for (const lang of LEGAL_LANGS) {
      const { container } = render(<LegalPage id="privacy" lang={lang} venueNotice={notice} />)
      const line = container.querySelector('[data-legal="venue-notice"]')
      expect(line?.textContent).toBe(`${legalChrome(lang).venueNotice} Club Night`)
      const link = within(line as HTMLElement).getByRole('link')
      expect(link.getAttribute('href')).toBe(notice.url)
      expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      cleanup()
    }
  })

  it('draws no venue line without a notice, as before', () => {
    for (const notice of [undefined, null]) {
      const { container } = render(<LegalPage id="privacy" lang="en" venueNotice={notice} />)
      expect(container.querySelector('[data-legal="venue-notice"]')).toBeNull()
      expect(container.textContent).not.toContain(legalChrome('en').venueNotice)
      cleanup()
    }
  })
})
