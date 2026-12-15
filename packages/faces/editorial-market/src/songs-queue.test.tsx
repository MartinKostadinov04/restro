// @vitest-environment jsdom
// Tonight's queue, the one screen where a guest sees somebody else's request (#528). What is held
// here is what the ticket's acceptance asks of the screen: an "Ask for it too" button on a waiting
// request that is not already theirs, none on one that is with the DJ (that set does not move,
// D164) and none on one they already asked for (a guest counts once, D166) — and **no amount
// against any request** (row 1.3: one price, no bidding, so the queue never shows what anybody
// paid). The one figure on the panel is tonight's price, which is what a join is charged (D197),
// and since #992 it is said on the button the guest taps rather than in a line above the list:
// their own tap's amount, not an amount shown to a third party (D162).
import {
  type SongQueueView,
  type SongsBinding,
  type SongsState,
  songAmountText,
} from '@restro/shell'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

const WITH_DJ = 'sq_0123456789abcdefABCDEF'
const WAITING = 'sq_0123456789abcdefABCDEG'
const HIS = 'sq_0123456789abcdefABCDEH'

const state: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 200, freeGreetingMinor: 200, currency: 'EUR' },
  tiedGreetings: true,
  freeStandingGreetings: true,
  freeTiedGreetings: false,
  freeStandaloneGreetings: false,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

const item = (
  over: Partial<SongQueueView['waiting'][number]>,
): SongQueueView['waiting'][number] => ({
  id: WAITING,
  title: 'Song A',
  artist: 'Artist A',
  supporters: 2,
  place: 1,
  name: null,
  mine: false,
  ...over,
})

const queue: SongQueueView = {
  withDj: [item({ id: WITH_DJ, title: 'Song D', artist: 'Artist D', place: null, supporters: 4 })],
  waiting: [item({}), item({ id: HIS, title: 'Song H', artist: 'Artist H', place: 2, mine: true })],
  waitingTotal: 5,
}

function bind(over: Partial<SongsBinding> = {}): SongsBinding {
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
    greeting: '',
    setGreeting: vi.fn(),
    standaloneGreeting: '',
    setStandaloneGreeting: vi.fn(),
    askGreeting: vi.fn(),
    resendGreeting: vi.fn(),
    sentGreetingWords: () => undefined,
    resendTiedGreeting: vi.fn(),
    resendingTied: null,
    buyGreeting: vi.fn(),
    ask: vi.fn(),
    asking: false,
    refusal: null,
    joined: null,
    withDj: null,
    withdraw: vi.fn(),
    withdrawing: null,
    queue,
    support: vi.fn(),
    supporting: null,
    report: vi.fn(),
    reporting: null,
    reportRefusal: null,
    payForm: { mount: vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() })) },
    payment: null,
    ...over,
  }
}

function draw(songs: SongsBinding, locale: 'en_US' | 'bg_BG' = 'en_US'): void {
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={songs} />)
}

describe('tonight’s queue on the guest’s screen (#528)', () => {
  it('links Restro’s privacy notice and terms at the foot, in the guest’s language, in another tab (#812)', () => {
    for (const [locale, suffix] of [
      ['en_US', '?lang=en'],
      ['bg_BG', ''],
    ] as const) {
      cleanup()
      draw(bind(), locale)
      const legal = screen.getByTestId('song-legal')
      const links = [...legal.querySelectorAll('a')]
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        `/legal/privacy${suffix}`,
        `/legal/terms${suffix}`,
      ])
      expect(links.map((link) => link.textContent)).toEqual(
        locale === 'en_US' ? ['Privacy', 'Terms'] : ['Поверителност', 'Условия'],
      )
      for (const link of links) expect(link.getAttribute('rel')).toContain('noopener')
    }
  })

  it("names the venue in Restro's notice link and links the venue's own notice where it has one (#1136)", () => {
    render(
      <EditorialMarketSongs
        view={richView()}
        songs={bind()}
        legal={{ venue: 'abcdefgh2345', privacyUrl: 'https://club.example/privacy' }}
      />,
    )
    const links = [...screen.getByTestId('song-legal').querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/legal/privacy?venue=abcdefgh2345&lang=en',
      '/legal/terms?lang=en',
      'https://club.example/privacy',
    ])
    expect(links[2]?.textContent).toBe('Venue’s privacy notice')
    cleanup()
    render(
      <EditorialMarketSongs
        view={richView()}
        songs={bind()}
        legal={{ venue: 'abcdefgh2345', privacyUrl: null }}
      />,
    )
    expect(screen.getByTestId('song-legal').querySelectorAll('a')).toHaveLength(2)
  })

  it('offers one second ask per waiting request that is not already theirs, and none elsewhere', () => {
    draw(bind())
    expect(screen.getAllByTestId('queue-item')).toHaveLength(3)
    const buttons = screen.getAllByTestId('queue-support')
    expect(buttons).toHaveLength(1)
    // The one button is on the waiting request they have not asked for yet. It is a paid row — it
    // has a place, which only a paid request does (D165) — so the name carries tonight's price,
    // which is what that join is charged (#992, D197), and opens with the visible label (WCAG 2.5.3).
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Ask for it too, €5.00: Song A by Artist A')
    // Their own is marked instead of offered a second ask.
    expect(screen.getAllByTestId('queue-mine')).toHaveLength(1)
  })

  it('asks the host for that request by its id, and nothing else', () => {
    const support = vi.fn()
    draw(bind({ support }))
    screen.getAllByTestId('queue-support')[0]?.click()
    expect(support).toHaveBeenCalledExactlyOnceWith(WAITING)
  })

  // Row 1.3 is held where it was aimed: no request's **own** amount is shown and nobody's payment
  // is. Where the one price is said has moved (#992, D197): onto the button the guest taps, instead
  // of a line above the list that claimed every row cost it — which stopped being true of a free
  // row. So the row's own lines are read here with the button's label taken out of them.
  it('shows no amount against any request: one price, named once on the button (row 1.3)', () => {
    draw(bind())
    for (const row of screen.getAllByTestId('queue-item')) {
      const join = row.querySelector('[data-testid="queue-support"]')?.textContent ?? ''
      expect((row.textContent ?? '').replace(join, '')).not.toMatch(/€|5\.00|EUR/)
    }
    // Said once, and on the control they commit with. The line above the list names no amount now.
    expect(screen.getAllByText(/€5\.00/)).toHaveLength(1)
    expect(screen.getByTestId('queue-support').textContent).toBe('Ask for it too, €5.00')
  })

  it('counts guests, and says where a request stands as a place, never as a time (D165)', () => {
    draw(bind())
    expect(screen.getByText('4 guests want it.')).toBeTruthy()
    expect(screen.getByText('Number 1 in the queue.')).toBeTruthy()
    expect(screen.getByText('Number 2 in the queue.')).toBeTruthy()
    expect(screen.getByText('And 3 more waiting.')).toBeTruthy()
    // With the DJ there is no number: that set has no order inside it (D164).
    expect(screen.getByText('With the DJ now.')).toBeTruthy()
    for (const row of screen.getAllByTestId('queue-item')) {
      expect(row.textContent ?? '').not.toMatch(/minute|hour|:\d\d/)
    }
  })

  it('is not a live region, and is named once: the panel names it, the list does not repeat it', () => {
    draw(bind())
    // The whole room's list refreshes on its own; a reader announcing every row of it says nothing
    // useful. His own request's lines keep their live region, which is why those are not touched.
    for (const row of screen.getAllByTestId('queue-item')) {
      expect(row.querySelectorAll('[role="status"]')).toHaveLength(0)
    }
    const list = document.querySelector('ul.sg-queue')
    expect(list).not.toBeNull()
    expect(list?.hasAttribute('aria-label')).toBe(false)
    expect(screen.getAllByText('Tonight’s queue')).toHaveLength(1)
  })

  it('holds every second ask while one is in flight, and says which one is going', () => {
    draw(bind({ supporting: WAITING }))
    const button = screen.getAllByTestId('queue-support')[0]
    expect(button?.hasAttribute('disabled')).toBe(true)
    expect(button?.getAttribute('aria-busy')).toBe('true')
    expect(button?.textContent).toBe('Sending…')
  })

  it('offers nothing at all when the venue cannot take a payment', () => {
    draw(bind({ state: { ...state, canPay: false } }))
    expect(screen.queryAllByTestId('queue-support')).toHaveLength(0)
    expect(screen.getAllByTestId('queue-item')).toHaveLength(3)
  })

  it('says it is empty rather than drawing an empty list', () => {
    draw(bind({ queue: { withDj: [], waiting: [], waitingTotal: 0 } }))
    expect(screen.queryAllByTestId('queue-item')).toHaveLength(0)
    expect(screen.getByText('Nobody has asked for a song yet.')).toBeTruthy()
  })

  // D182 point 6, Martin 12-04: the room's list is a block of provider-sourced titles, so it
  // carries the mark once, at the panel's foot, and never on a row. Counted, so a mark on a row
  // fails here. The same query as `songs.test.tsx`.
  const marks = (root: ParentNode) => root.querySelectorAll('[data-testid="song-mark-block"]')
  const panel = () => screen.getByRole('region', { name: 'Tonight’s queue' })

  it('carries the mark once in the queue panel, at its foot, when the list has titles', () => {
    draw(bind())
    const section = panel()
    expect(marks(section)).toHaveLength(1)
    const mark = marks(section)[0]
    const list = section.querySelector('ul.sg-queue')
    if (!mark || !list) throw new Error('the panel is missing a part')
    // Below the list: the foot of the panel, as in search and decide.
    expect(list.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('carries no mark when the list is empty: no title is shown, so none is owed', () => {
    draw(bind({ queue: { withDj: [], waiting: [], waitingTotal: 0 } }))
    expect(marks(panel())).toHaveLength(0)
  })

  it('never puts the mark on a row of the room’s list', () => {
    draw(bind())
    const section = panel()
    const list = section.querySelector('ul.sg-queue')
    if (!list) throw new Error('the panel has no list')
    expect(list.querySelectorAll('li')).toHaveLength(3)
    expect(marks(list)).toHaveLength(0)
    expect(section.querySelector('li [data-testid="song-mark-block"]')).toBeNull()
  })

  it('carries the mark with a closed door and no requests of their own: the page’s only one', () => {
    // The gap this closes: the panel is drawn, search and decide are not, and there is no block of
    // their own requests either — so without this mark the page would show provider titles bare.
    draw(bind({ state: { ...state, door: 'closed', mine: [] } }))
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(marks(document.body)).toHaveLength(1)
    expect(marks(panel())).toHaveLength(1)
  })

  // The price on the button did not cost the imperative: the label still opens on Поискай (rule 12).
  // The amount comes from the formatter, because the Bulgarian one writes it with a non-breaking
  // space a literal here would silently get wrong.
  it('asks in Bulgarian in the imperative, and explains in the polite plural', () => {
    draw(bind(), 'bg_BG')
    expect(screen.getAllByTestId('queue-support')[0]?.textContent).toBe(
      `Поискай я за ${songAmountText(500, 'EUR', 'bg_BG')}`,
    )
    expect(screen.getByTestId('queue-mine').textContent).toBe('Вече поискахте тази песен.')
  })
})
