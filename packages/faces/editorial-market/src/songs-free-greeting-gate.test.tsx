// @vitest-environment jsdom
// The greeting panel's gate where a song has a price and a payment account is missing (#1142).
//
// A greeting given away takes no money, so it needs no payment account (D196); a greeting with a
// price still does. The page used to hang the panel off the song's own gate, so a venue that
// charged for songs, had no account and gave greetings away showed the cannot-pay notice and no
// panel, while the server would have taken the greeting. These four shapes pin the one that
// changes and the three that must not:
//
//   song price | greeting price | give-away | account | wanted
//   set        | empty          | on        | none    | drawn, free   (the fix)
//   set        | empty          | on        | yes     | drawn, free   (unchanged)
//   set        | set            | -         | none    | hidden        (unchanged)
//   none       | empty          | on        | none    | drawn, free   (unchanged)
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

/** Anything that reads as money: a currency, a decimal amount or a Bulgarian lev. */
const MONEY = /€|\$|EUR|BGN|лв|\d+[.,]\d\d/

const BASE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, greetingMinor: null, currency: 'EUR' },
  greetings: true,
  freeGreetings: true,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: false,
  mine: [],
}

function bind(state: SongsState): SongsBinding {
  return {
    stage: 'ready',
    state,
    retry: vi.fn(),
    query: '',
    setQuery: vi.fn(),
    searchStatus: 'idle',
    hits: [],
    narrowed: false,
    searchWider: vi.fn(),
    picked: null,
    pick: vi.fn(),
    name: '',
    setName: vi.fn(),
    email: '',
    setEmail: vi.fn(),
    greetingWords: '',
    setGreetingWords: vi.fn(),
    orderGreeting: vi.fn(),
    ask: vi.fn(),
    asking: false,
    refusal: null,
    joined: null,
    withDj: null,
    withDjRequest: null,
    withdraw: vi.fn(),
    withdrawing: null,
    queue: null,
    support: vi.fn(),
    supporting: null,
    priceChange: null,
    stepBack: vi.fn(),
    report: vi.fn(),
    reporting: null,
    reportRefusal: null,
    payForm: { mount: vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() })) },
    payment: null,
  }
}

function draw(locale: Locale, state: SongsState): void {
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={bind(state)} />)
}

describe.each(LANGUAGES)(
  'the greeting panel gate with a song price, in %s (#1142)',
  (_n, locale) => {
    const words = stringsFor(locale).songs

    function expectFreeGreetingPanel(): void {
      const panel = screen.getByRole('region', { name: words.greetingOnly.title })
      expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
      expect(panel.textContent).toContain(words.greetingOnly.hintFree)
      expect(panel.textContent ?? '').not.toMatch(MONEY)
    }

    it('row 1: song priced, greeting given away, no account: the free panel is drawn', () => {
      draw(locale, BASE)
      expectFreeGreetingPanel()
      // The song side is still closed: the notice stays and no search is offered.
      expect(screen.getByText(words.cannotPay)).toBeTruthy()
      expect(document.querySelector('[data-song-search]')).toBeNull()
    })

    it('row 2: the same venue with an account connected: the free panel is drawn as before', () => {
      draw(locale, { ...BASE, canPay: true })
      expectFreeGreetingPanel()
      expect(screen.queryByText(words.cannotPay)).toBeNull()
      expect(document.querySelector('[data-song-search]')).not.toBeNull()
    })

    it('row 3: a priced greeting with no account stays hidden, the notice stays', () => {
      draw(locale, {
        ...BASE,
        price: { requestMinor: 500, greetingMinor: 400, currency: 'EUR' },
      })
      expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
      expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
      expect(screen.getByText(words.cannotPay)).toBeTruthy()
    })

    it('row 4: no song price, no account, greetings given away: the free panel is drawn', () => {
      draw(locale, { ...BASE, price: null })
      expectFreeGreetingPanel()
      expect(screen.queryByText(words.cannotPay)).toBeNull()
    })

    it('row 1 with the give-away switch off: no panel, so the fix opens nothing the venue shut', () => {
      draw(locale, { ...BASE, freeGreetings: false })
      expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
    })
  },
)
