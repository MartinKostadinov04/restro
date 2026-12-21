// @vitest-environment jsdom
// /legal/privacy?venue=<code> (#1136): the code only picks which published files are read. A code
// that leads to a published venue with a notice address starts the page with a line linking it; a
// forged, unknown or withdrawn code, or one whose venue gave no address, draws the page as it is
// without one and never draws the query's value. A code that led to a notice is drawn back only in
// the language switch's link, so the other language keeps the line. The publish store is in memory.
import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import PrivacyPage from './page'

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const CODE = 'abcdefgh2345'
const QUIET = 'quietcode234'
const QUIET_VENUE = 'vn_ZYXWVUTSRQPONMLKJIHGFE'
const PRIVACY = 'https://club.example/privacy'

const bookingFile = (venueId: string, privacyUrl?: string) => ({
  venue_id: venueId,
  name: 'Club Night',
  on: false,
  time_zone: 'Europe/Sofia',
  day_ends_at: '07:00',
  hours: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
  closed_dates: [],
  ...(privacyUrl === undefined ? {} : { privacy_url: privacyUrl }),
})

const FILES: Record<string, unknown> = {
  [`v/${CODE}.json`]: { venue_id: VENUE, menu_id: 'nd_0123456789ABCDEFGHIJKL', slug: 'club' },
  [`b/${VENUE}.json`]: bookingFile(VENUE, PRIVACY),
  [`v/${QUIET}.json`]: { venue_id: QUIET_VENUE, menu_id: 'nd_0123456789ABCDEFGHIJKL', slug: 'q' },
  [`b/${QUIET_VENUE}.json`]: bookingFile(QUIET_VENUE),
}

vi.mock('@/server/log', () => ({ logError: vi.fn() }))
vi.mock('@/server/publish/table-token', () => ({
  getTokenSource: async () => ({
    async get(path: string) {
      const file = FILES[path]
      return file === undefined ? null : new TextEncoder().encode(JSON.stringify(file))
    },
  }),
}))

async function draw(query: Record<string, string | string[]>) {
  const page = await PrivacyPage({ searchParams: Promise.resolve(query) } as never)
  return render(page).container
}

describe('/legal/privacy (#1136)', () => {
  it("links the venue's own notice for a published venue's code", async () => {
    const container = await draw({ venue: CODE, lang: 'en' })
    const line = container.querySelector('[data-legal="venue-notice"]')
    expect(line?.textContent).toBe('This venue’s own notice: Club Night')
    expect(line?.querySelector('a')?.getAttribute('href')).toBe(PRIVACY)
    // The code comes back only in the switch to Bulgarian, and never in the link to the terms.
    const hrefs = [...container.querySelectorAll('a[href^="/legal/"]')].map((a) =>
      a.getAttribute('href'),
    )
    expect(hrefs).toEqual(['/legal/terms?lang=en', `/legal/privacy?venue=${CODE}`])
    expect(container.innerHTML.split(CODE)).toHaveLength(2)
  })

  it('draws no line, and never the value, for a code that leads to no notice', async () => {
    for (const venue of [
      QUIET,
      'unknown12345',
      VENUE,
      'https://evil.example/notice',
      '<b>forged</b>',
      [CODE, CODE],
    ]) {
      const container = await draw({ venue })
      expect(container.querySelector('[data-legal="venue-notice"]'), String(venue)).toBeNull()
      for (const part of [venue].flat()) expect(container.innerHTML).not.toContain(part)
    }
  })
})
