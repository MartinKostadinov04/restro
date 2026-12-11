// @vitest-environment jsdom
// The song screen and the menu's entry to it (#524), drawn with the shell's real words in both
// languages. It holds the ticket's lines (moved here from the host's own screen when the screen
// became the face's, D105):
//
//   - the hold wording (row 1.22) is on the screen at all three points: where he decides, on the
//     waiting screen, and in the release message;
//   - no screen shows a time estimate (rows 1.11, 1.14, D165), asserted as an absence;
//   - the provider's mark, its link and its terms' link stand with the results (D182 point 6), and
//     the mark is the shell's piece, drawn whenever the search is;
//   - no word "round" or "кръг" anywhere a person reads (orders, never rounds);
//   - the request is drawn from the host's reading and never from a local success (D72);
//   - the entry shows with or without a table code, and only where the host gives the link.

import {
  type Locale,
  type SongsBinding,
  type SongsState,
  songSourceView,
  stringsFor,
} from '@restro/shell'
import { assertFaceScopedCss, assertThemeOnlyCss, fixture } from '@restro/shell/testing'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorialMarketFace } from './face'
import { EditorialMarketSongs } from './songs'
import { SONGS_CSS, SONGS_ENTRY_CSS } from './songs-css'
import { richView, viewOf } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

const STATE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
  tiedGreetings: true,
  freeStandingGreetings: false,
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

type Mine = SongsState['mine'][number]
const request = (over: Partial<Mine> = {}): Mine => ({
  id: 'sq_0123456789abcdefABCDEF' as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  // Their own ask, which the request's kind is not once another guest has paid for the same song
  // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
  ownFree: over.isFree ?? false,
  status: 'waiting',
  place: 3,
  greeting: null,
  greetingResent: false,
  ahead: null,
  moneyState: 'held',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: true,
  withdrawn: false,
  moneyWasHeld: true,
  report: null,
  canReport: false,
  ...over,
})

const binding = (over: Partial<SongsBinding> = {}): SongsBinding => ({
  stage: 'ready',
  state: STATE,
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
  queue: null,
  support: vi.fn(),
  supporting: null,
  report: vi.fn(),
  reporting: null,
  reportRefusal: null,
  payment: null,
  ...over,
})

/** Anything that reads as a promise of a time, in either language. */
const TIME_PROMISE =
  /\b(about|around|approx|roughly|eta|soon|shortly)\b|около|приблизително|скоро|след\s+\d|~|≈/i
/** A number of minutes, seconds or hours. */
const DURATION = /\d+\s*(min|мин|sec|сек|hour|час|h\b|ч\b)/i

/** The text a guest reads: the page without its stylesheet, whose comments say "table" and times. */
function readable(node: HTMLElement): string {
  const copy = node.cloneNode(true) as HTMLElement
  for (const style of copy.querySelectorAll('style')) style.remove()
  return copy.textContent ?? ''
}

const PICKED = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }

function draw(locale: Locale, over: Partial<SongsBinding> = {}, state: SongsState = STATE) {
  return render(
    <EditorialMarketSongs view={{ ...richView(), locale }} songs={binding({ state, ...over })} />,
  )
}

describe.each(LANGUAGES)('the song screen in %s', (_name, locale) => {
  const words = stringsFor(locale).songs
  const rule = words.hold.rule(90)

  it('says the hold rule where he decides, with the price and the total before the button', () => {
    draw(locale, { picked: PICKED })
    expect(screen.getByTestId('hold-rule').textContent).toBe(rule)
    expect(rule).toMatch(/90/)
    const button = screen.getAllByRole('button').at(-1)
    expect(button?.textContent).toMatch(/5/)
  })

  it('adds the greeting’s own price to the button only once he has typed a greeting', () => {
    const { unmount } = draw(locale, { picked: PICKED })
    const plain = screen.getAllByRole('button').at(-1)?.textContent
    unmount()
    draw(locale, { picked: PICKED, greeting: 'Happy birthday' })
    const withGreeting = screen.getAllByRole('button').at(-1)?.textContent
    expect(withGreeting).not.toBe(plain)
    expect(withGreeting).toMatch(/8/)
  })

  it('says the hold rule on the waiting screen, with his place', () => {
    draw(locale, {}, { ...STATE, mine: [request()] })
    expect(screen.getByTestId('hold-rule').textContent).toBe(rule)
    expect(screen.getByTestId('song-place').textContent).toBe(words.mine.place(3))
  })

  it('says "with the DJ now" once it reaches the set, with no place invented', () => {
    draw(
      locale,
      {},
      { ...STATE, mine: [request({ status: 'with_dj', place: null, canWithdraw: false })] },
    )
    expect(screen.getByTestId('song-place').textContent).toBe(words.mine.withDj)
    expect(screen.queryByRole('button', { name: words.mine.withdraw })).toBeNull()
  })

  it('says the hold rule in the release message when the minutes ran out', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({
            status: 'released',
            moneyState: 'released',
            reason: 'not_played_in_time',
            canWithdraw: false,
          }),
        ],
      },
    )
    const released = screen.getByTestId('hold-released').textContent ?? ''
    expect(released).toBe(words.mine.releasedNotInTime(90))
    expect(released).toMatch(/90/)
  })

  it('says the money was only held when he took the request back', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({
            status: 'withdrawn',
            moneyState: 'released',
            reason: 'withdrawn',
            canWithdraw: false,
            withdrawn: true,
          }),
        ],
      },
    )
    expect(screen.getByTestId('hold-released').textContent).toBe(words.mine.released)
  })

  it('tells a card that was never completed in its own words, with no refund word near it', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({
            status: 'released',
            moneyState: 'released',
            reason: 'card_not_completed',
            canWithdraw: false,
          }),
        ],
      },
    )
    const text = screen.getByTestId('song-request').textContent ?? ''
    expect(text).not.toMatch(/refund|връщ|върна|възстанов/i)
    expect(screen.queryByTestId('hold-released')).toBeNull()
  })

  it('shows no time estimate on any screen of a request', () => {
    const stages = [
      request(),
      request({ status: 'with_dj', place: null }),
      request({ isFree: true, moneyState: null, place: null }),
      request({ moneyState: 'awaiting_guest' }),
      request({ status: 'played', moneyState: 'captured', canWithdraw: false }),
    ]
    for (const one of stages) {
      const { container, unmount } = draw(locale, {}, { ...STATE, mine: [one] })
      // The hold rule's own "ninety minutes" is the venue's release rule, not an estimate.
      for (const node of container.querySelectorAll('[data-testid="hold-rule"]')) node.remove()
      const text = readable(container)
      expect(text, JSON.stringify(one)).not.toMatch(TIME_PROMISE)
      expect(text, JSON.stringify(one)).not.toMatch(DURATION)
      unmount()
    }
  })

  it('draws the provider’s mark, its link and its terms beside the results', () => {
    draw(locale, {
      query: 'abc',
      searchStatus: 'done',
      hits: [{ providerRef: 'abc', title: 'A', artist: 'B' }],
    })
    const source = screen.getByTestId('song-source')
    const mark = within(screen.getByTestId('song-mark-block')).getByTestId('song-source-mark')
    const view = songSourceView()
    expect(mark.getAttribute('href')).toBe(view.markHref)
    expect(mark.getAttribute('href')).toMatch(/^https:\/\//)
    const image = mark.querySelector('img')
    expect(image?.getAttribute('src')).toBe(view.mark.src)
    expect(image?.getAttribute('src')).toMatch(/^\/provider\//)
    expect(image?.getAttribute('alt')).toBe(words.source.markAlt)
    expect(image?.getAttribute('width')).toBe('227')
    expect(image?.getAttribute('height')).toBe('81')
    const dark = mark.querySelector('img.sg-mark-dark')
    expect(dark?.getAttribute('src')).toBe(view.mark.srcDark)
    expect(dark?.getAttribute('alt')).toBe(words.source.markAlt)
    const sentence = within(source).getByTestId('song-source-sentence')
    expect(sentence.textContent).toBe(
      `${words.source.termsBefore}${words.source.terms}${words.source.termsAfter}`,
    )
    expect(sentence.querySelector('a')).toBe(within(source).getByTestId('song-source-terms'))
    expect(source.querySelector('img')).toBeNull()
    expect(within(source).getByTestId('song-source-terms').getAttribute('href')).toMatch(
      /^https:\/\/.*terms/,
    )
  })

  it('draws the mark with an empty result list too: it stands wherever the search does', () => {
    draw(locale, { query: '', searchStatus: 'idle', hits: [] })
    expect(screen.getByTestId('song-source-mark')).toBeTruthy()
  })

  // #963: two limits narrow the search, and each says what it means for him. The night's own
  // ration holds until the night is over; one room's own brake lifts on its own, with no time
  // promised (D165). Neither is a refusal: whatever our own table holds still shows.
  it('says the limit that narrowed the search in that limit’s own words', () => {
    const { unmount } = draw(locale, { query: 'presl', searchStatus: 'done', narrowed: 'tonight' })
    expect(readable(document.body)).toContain(words.search.narrowed)
    expect(readable(document.body)).not.toContain(words.search.narrowedForNow)
    unmount()
    draw(locale, { query: 'presl', searchStatus: 'done', narrowed: 'forNow' })
    expect(readable(document.body)).toContain(words.search.narrowedForNow)
    expect(readable(document.body)).not.toContain(words.search.narrowed)
  })

  it('promises no time and counts nothing in either narrowed line', () => {
    for (const line of [words.search.narrowed, words.search.narrowedForNow]) {
      expect(line).not.toMatch(TIME_PROMISE)
      expect(line).not.toMatch(DURATION)
      expect(line).not.toMatch(/\d/)
    }
    expect(words.search.narrowedForNow).not.toBe(words.search.narrowed)
  })

  // A narrowed search that finds nothing still says so, and says it in the announced paragraph:
  // the narrowed line beside it carries no role, so this is the only thing a guest who cannot see
  // the empty list is told. What it drops is the advice to try another spelling, which was never
  // the reason here.
  it('still says nothing was found when a narrowed search finds nothing, in the announced line', () => {
    draw(locale, { query: 'presl', searchStatus: 'done', hits: [], narrowed: 'forNow' })
    const announced = screen.getByRole('status')
    expect(announced.textContent).toBe(words.search.noHits)
    expect(announced.textContent).not.toBe(words.search.none)
    expect(words.search.noHits).not.toMatch(/spelling|изписване/i)
    // And the narrowed line is still there, outside the announced paragraph, with the reason.
    expect(readable(document.body)).toContain(words.search.narrowedForNow)
  })

  it('keeps the spelling advice for an empty search that was not narrowed', () => {
    draw(locale, { query: 'presl', searchStatus: 'done', hits: [] })
    expect(screen.getByRole('status').textContent).toBe(words.search.none)
    expect(readable(document.body)).not.toContain(words.search.narrowed)
    expect(readable(document.body)).not.toContain(words.search.narrowedForNow)
  })

  // D182 point 6, Martin 12-04: the mark shows once for each block of provider-sourced titles
  // and never on a row. Counted, so a mark added to a row fails here.
  const marks = (root: ParentNode) => root.querySelectorAll('[data-testid="song-mark-block"]')

  it('draws the mark once on the decide step (and no terms sentence in it), inside the decide panel', () => {
    const { container } = draw(locale, { picked: PICKED })
    expect(marks(container).length).toBe(1)
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(marks(panel).length).toBe(1)
    expect(panel.querySelector('[data-testid="song-source"]')).toBeNull()
  })

  it('draws the mark once above his own requests, and never inside a row', () => {
    const rows = [request(), request({ id: 'sq_zyxwvutsrqponmlkjihgfe' as Mine['id'] })]
    const { container } = draw(locale, {}, { ...STATE, door: 'closed', mine: rows })
    expect(marks(container).length).toBe(1)
    const section = screen.getByRole('region', { name: words.mine.title })
    expect(marks(section).length).toBe(1)
    const list = section.querySelector('ul.sg-mine')
    expect(list?.querySelectorAll('li').length).toBe(2)
    expect(list && marks(list).length).toBe(0)
    expect(section.querySelector('li [data-testid="song-mark-block"]')).toBeNull()
    const mark = marks(section)[0]
    const heading = section.querySelector('h2')
    if (!mark || !heading || !list) throw new Error('the section is missing a part')
    // Above the list, below the heading.
    expect(heading.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mark.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('draws the mark once beside several results, and never inside a result row', () => {
    const hits = [
      { providerRef: 'aaa', title: 'A', artist: 'B' },
      { providerRef: 'bbb', title: 'C', artist: 'D' },
      { providerRef: 'ccc', title: 'E', artist: 'F' },
    ]
    const { container } = draw(locale, { query: 'abc', searchStatus: 'done', hits })
    expect(marks(container).length).toBe(1)
    expect(container.querySelectorAll('ul.sg-results li').length).toBe(3)
    expect(container.querySelector('li [data-testid="song-mark-block"]')).toBeNull()
  })

  it('says the terms sentence exactly once, at the foot of the page, in every state', () => {
    const states: readonly [Partial<SongsBinding>, SongsState][] = [
      [{ picked: PICKED }, STATE],
      [{ query: 'abc', searchStatus: 'done', hits: [PICKED] }, STATE],
      [{}, { ...STATE, door: 'closed', mine: [request()] }],
      [{}, { ...STATE, door: 'off' }],
      [{ stage: 'loading', state: null }, STATE],
      [{ stage: 'failed', state: null }, STATE],
    ]
    for (const [over, state] of states) {
      const { container, unmount } = draw(locale, over, state)
      expect(container.querySelectorAll('[data-testid="song-source"]').length).toBe(1)
      expect(container.querySelectorAll('[data-testid="song-source-terms"]').length).toBe(1)
      const main = container.querySelector('main.sg-page')
      expect(main?.lastElementChild?.getAttribute('data-testid')).toBe('song-source')
      unmount()
    }
  })

  it('never says "round" or "кръг"', () => {
    expect(JSON.stringify(words, (_k, v) => (typeof v === 'function' ? v(1, 2) : v))).not.toMatch(
      /round|кръг/i,
    )
  })

  it('asks for no table', () => {
    draw(locale, { picked: PICKED })
    expect(readable(document.body)).not.toMatch(/btableb|маса/i)
  })
})

describe('focus and announcements', () => {
  const view = { ...richView(), locale: 'en_US' as Locale }
  const bound = (over: Partial<SongsBinding> = {}) => binding({ state: STATE, ...over })

  it('moves the focus to the chosen song, and back to the search when he leaves the decision', () => {
    const { rerender } = render(<EditorialMarketSongs view={view} songs={bound()} />)
    // Nothing steals the focus when the page opens.
    expect(document.activeElement).toBe(document.body)

    rerender(<EditorialMarketSongs view={view} songs={bound({ picked: PICKED })} />)
    expect(document.activeElement?.tagName).toBe('H2')
    expect(document.activeElement?.textContent).toBe('Song A')

    // "Choose another song", or a sent ask (which clears the pick): the search again.
    rerender(<EditorialMarketSongs view={view} songs={bound({ picked: null })} />)
    expect(document.activeElement).toBe(screen.getByRole('searchbox'))
  })

  it('announces the number of songs when the results arrive', () => {
    draw('en_US', {
      query: 'abc',
      searchStatus: 'done',
      hits: [
        { providerRef: 'a', title: 'A', artist: 'B' },
        { providerRef: 'b', title: 'C', artist: 'D' },
      ],
    })
    const hint = document.querySelector('p[role="status"].sg-hint')
    expect(hint?.textContent).toBe('2 songs found')
  })

  it('announces the place, "with the DJ now" and played in a status region', () => {
    for (const [one, text] of [
      [request(), 'You are number 3 in the queue.'],
      [request({ status: 'with_dj', place: null, canWithdraw: false }), 'With the DJ now.'],
      [request({ status: 'played', moneyState: 'captured', canWithdraw: false }), 'Played · paid'],
    ] as const) {
      const { unmount } = draw('en_US', {}, { ...STATE, mine: [one] })
      expect(screen.getAllByRole('status').map((node) => node.textContent)).toContain(text)
      unmount()
    }
  })

  it('writes the card deadline in the venue’s zone, never the phone’s', () => {
    const mount = vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() }))
    const payment = {
      requestId: request().id,
      reply: {
        state: 'form' as const,
        reason: null,
        form: { provider: 'sim', values: { a: 'b' }, endsAt: '2026-11-26T20:30:00Z' },
      },
    }
    draw(
      'en_US',
      { payForm: { mount }, payment },
      { ...STATE, timeZone: 'Europe/Sofia', mine: [request({ moneyState: 'awaiting_guest' })] },
    )
    expect(screen.getByText('Finish by 22:30.')).toBeTruthy()
    cleanup()
    draw(
      'en_US',
      { payForm: { mount }, payment },
      { ...STATE, timeZone: 'UTC', mine: [request({ moneyState: 'awaiting_guest' })] },
    )
    expect(screen.getByText('Finish by 20:30.')).toBeTruthy()
  })
})

describe('asking again', () => {
  it('offers "Ask for another song" on a played or ended request and focuses the search', () => {
    draw(
      'en_US',
      {},
      {
        ...STATE,
        mine: [request({ status: 'played', moneyState: 'captured', canWithdraw: false })],
      },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Ask for another song' }))
    expect(document.activeElement?.getAttribute('data-song-search')).not.toBeNull()
  })

  it('offers it on no request that is still waiting', () => {
    draw('en_US', {}, { ...STATE, mine: [request()] })
    expect(screen.queryByRole('button', { name: 'Ask for another song' })).toBeNull()
  })
})

describe('what the screen sends and what it shows (D72)', () => {
  it('sends the ask and shows no request that the host has not read back as his', () => {
    const ask = vi.fn()
    draw('en_US', { picked: PICKED, ask })
    fireEvent.click(screen.getByRole('button', { name: /request for/i }))
    expect(ask).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('song-request')).toBeNull()
  })

  it('shows a refusal in words and keeps the screen filled', () => {
    draw('en_US', { picked: PICKED, refusal: 'already_supporting' })
    expect(screen.getByRole('alert').textContent).toBe(
      'You already asked for this song. Choose another one.',
    )
  })

  it('draws the host’s card form in the slot while the card step is open', () => {
    const mount = vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() }))
    draw(
      'en_US',
      {
        payForm: { mount },
        payment: {
          requestId: request().id,
          reply: {
            state: 'form',
            reason: null,
            form: {
              provider: 'sim',
              values: { a: 'b' },
              endsAt: '2026-11-26T22:30:00+02:00',
            },
          },
        },
      },
      { ...STATE, mine: [request({ moneyState: 'awaiting_guest' })] },
    )
    expect(screen.getByTestId('song-request').getAttribute('data-stage')).toBe('card')
    expect(mount).toHaveBeenCalledOnce()
  })
})

describe('a venue that is not taking requests', () => {
  it('says so and offers no search, and keeps his own requests', () => {
    draw('en_US', {}, { ...STATE, door: 'closed', mine: [request()] })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByText(stringsFor('en_US').songs.closed.title)).toBeTruthy()
    expect(screen.getByTestId('song-request')).toBeTruthy()
  })

  it('offers no search while the venue cannot take a payment, and says why', () => {
    draw('en_US', {}, { ...STATE, canPay: false })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByText(stringsFor('en_US').songs.cannotPay)).toBeTruthy()
  })
})

describe('the stylesheets', () => {
  it('hold no colour of their own and stay inside the face’s root', () => {
    for (const css of [SONGS_CSS, SONGS_ENTRY_CSS]) {
      assertThemeOnlyCss(css)
      assertFaceScopedCss(css)
    }
  })

  it('animate only a press: tokens for every curve and time, none under reduced motion', () => {
    for (const css of [SONGS_CSS, SONGS_ENTRY_CSS]) {
      const outsideTokens = css.replace(/--rm-(ease-out|dur-press):[^;]+;/g, '')
      expect(outsideTokens).not.toMatch(/cubic-bezier\(|\b\d+m?s\b/)
      expect(css).not.toMatch(
        /infinite|animation-delay|animation-timeline|view-transition|steps\(|@property|will-change/,
      )
      expect(css).toMatch(/prefers-reduced-motion: reduce/)
    }
  })
})

describe('the menu’s entry', () => {
  const html = (links?: { songRequests?: string }, tableLabel?: string) =>
    renderToStaticMarkup(
      <EditorialMarketFace
        view={{ ...viewOf(fixture('one-column')), locale: 'en_US' }}
        {...(links === undefined ? {} : { venueLinks: links })}
        {...(tableLabel === undefined ? {} : { tableLabel })}
      />,
    )

  it('draws "Ask for a song" as a link to the host’s path, with no table code', () => {
    const out = html({ songRequests: '/m/club/night/songs' })
    expect(out).toContain('data-slot="menu.song_requests"')
    expect(out).toContain('href="/m/club/night/songs"')
    expect(out).toContain('Ask for a song')
    expect(out).not.toContain('Table ')
  })

  it('draws it the same with a table code, and never writes the table into the link', () => {
    const out = html({ songRequests: '/m/club/night/songs' }, '12')
    expect(out).toContain('data-slot="menu.song_requests"')
    expect(out).toContain('Table 12')
    expect(out).not.toMatch(/href="[^"]*12[^"]*songs"/)
  })

  it('draws nothing without the link, and no sheet for it', () => {
    for (const out of [html(), html({})]) {
      expect(out).not.toContain('menu.song_requests')
      expect(out).not.toContain('rm-venuelink')
    }
  })

  it('draws no link that leaves the host’s own addresses', () => {
    for (const bad of [
      'https://example.test/songs',
      '//example.test/songs',
      'javascript:alert(1)',
      '/\\evil.test',
    ]) {
      expect(html({ songRequests: bad })).not.toContain('menu.song_requests')
    }
  })

  it('says it in Bulgarian for a Bulgarian menu', () => {
    const out = renderToStaticMarkup(
      <EditorialMarketFace
        view={{ ...viewOf(fixture('one-column')), locale: 'bg_BG' }}
        venueLinks={{ songRequests: '/m/club/night/songs' }}
      />,
    )
    expect(out).toContain('Поискай песен')
  })
})
