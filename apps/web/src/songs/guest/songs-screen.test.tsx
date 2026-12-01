// @vitest-environment jsdom
// The guest's song screen (#524), drawn with the real messages in both languages. It holds the
// ticket's four lines:
//
//   - the hold wording (row 1.22) is on the screen at all three points: where he decides, on the
//     waiting screen, and in the release message;
//   - no screen shows a time estimate (rows 1.11, 1.14, D165), asserted as an absence;
//   - the provider's mark, its link and its terms' link stand with the results (D182 point 6);
//   - no word "round" or "кръг" anywhere a person reads (orders, never rounds).

import type { SongsState } from '@restro/shell'
import { render, screen, within } from '@testing-library/react'
import { createTranslator } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'
import { SongsScreen, type SongText } from './songs-screen'
import type { Songs } from './use-songs'

vi.mock('@/music/actions', () => ({ searchSongsAction: vi.fn() }))

type Language = readonly [string, 'en_US' | 'bg_BG', Record<string, unknown>, 'en' | 'bg']
const LANGUAGES: readonly Language[] = [
  ['English', 'en_US', en.songGuest, 'en'],
  ['Bulgarian', 'bg_BG', bg.songGuest, 'bg'],
]

const textOf = (words: Record<string, unknown>, locale: 'en' | 'bg'): SongText => {
  const translator = createTranslator({
    locale,
    messages: { songGuest: words },
    namespace: 'songGuest',
  }) as unknown as SongText
  return (key, values) => translator(key, values)
}

const STATE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, currency: 'EUR' },
  tiedGreetings: true,
  showNames: true,
  releaseMinutes: 90,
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
  status: 'waiting',
  place: 3,
  greeting: null,
  moneyState: 'held',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: true,
  withdrawn: false,
  ...over,
})

const songs = (over: Partial<Songs> = {}): Songs => ({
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
  greeting: '',
  setGreeting: vi.fn(),
  ask: vi.fn(),
  asking: false,
  refusal: null,
  joined: false,
  withdraw: vi.fn(),
  withdrawing: null,
  payment: null,
  cardReturned: vi.fn(),
  markRedirect: vi.fn(),
  ...over,
})

/** Anything that reads as a promise of a time, in either language. */
const TIME_PROMISE =
  /\b(about|around|approx|roughly|eta|soon|shortly)\b|около|приблизително|скоро|след\s+\d|~|≈/i
/** A number of minutes, seconds or hours. */
const DURATION = /\d+\s*(min|мин|sec|сек|hour|час|h\b|ч\b)/i

function draw(language: Language, over: Partial<Songs>, state = STATE) {
  const [, locale, words, code] = language
  return render(
    <SongsScreen
      songs={songs({ state, ...over })}
      t={textOf(words, code)}
      locale={locale}
      look={null}
    />,
  )
}

describe.each(LANGUAGES)('the song screen in %s', (...language) => {
  const [, , words, code] = language
  const t = textOf(words, code)
  const rule = t('hold.rule', { minutes: 90 })

  it('says the hold rule where he decides, with the price and the total before the button', () => {
    draw(language, { picked: { providerRef: 'abc', title: 'Song A', artist: 'Artist A' } })
    expect(screen.getByTestId('hold-rule').textContent).toBe(rule)
    expect(rule).toMatch(/90/)
    // One price, shown before he commits: the request's, and the button carries the total.
    const button = screen.getAllByRole('button').at(-1)
    expect(button?.textContent).toMatch(/5/)
  })

  it('adds the greeting’s own price to the button only once he has typed a greeting', () => {
    const picked = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }
    const { unmount } = draw(language, { picked })
    const plain = screen.getAllByRole('button').at(-1)?.textContent
    unmount()
    draw(language, { picked, greeting: 'Happy birthday' })
    const withGreeting = screen.getAllByRole('button').at(-1)?.textContent
    expect(withGreeting).not.toBe(plain)
  })

  it('says the hold rule on the waiting screen, with his place', () => {
    draw(language, {}, { ...STATE, mine: [request()] })
    expect(screen.getByTestId('hold-rule').textContent).toBe(rule)
    expect(screen.getByTestId('song-place').textContent).toBe(t('mine.place', { place: 3 }))
  })

  it('says "with the DJ now" once it reaches the set, with no place invented', () => {
    draw(
      language,
      {},
      { ...STATE, mine: [request({ status: 'with_dj', place: null, canWithdraw: false })] },
    )
    expect(screen.getByTestId('song-place').textContent).toBe(t('mine.withDj'))
    expect(screen.queryByRole('button', { name: t('mine.withdraw') })).toBeNull()
  })

  it('says the hold rule in the release message when the minutes ran out', () => {
    draw(
      language,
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
    expect(released).toBe(t('mine.releasedNotInTime', { minutes: 90 }))
    expect(released).toMatch(/90/)
  })

  it('tells a card that was never completed in its own words, with no refund word near it', () => {
    draw(
      language,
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
      const { container, unmount } = draw(language, {}, { ...STATE, mine: [one] })
      // The hold rule's own "ninety minutes" is the venue's release rule, not an estimate.
      for (const node of container.querySelectorAll('[data-testid="hold-rule"]')) node.remove()
      const text = container.textContent ?? ''
      expect(text, JSON.stringify(one)).not.toMatch(TIME_PROMISE)
      expect(text, JSON.stringify(one)).not.toMatch(DURATION)
      unmount()
    }
  })

  it('draws the provider’s mark, its link and its terms beside the results', () => {
    draw(language, {
      query: 'abc',
      searchStatus: 'done',
      hits: [{ providerRef: 'abc', title: 'A', artist: 'B' }],
    })
    const source = screen.getByTestId('song-source')
    const mark = within(source).getByTestId('song-source-mark')
    expect(mark.getAttribute('href')).toMatch(/^https:\/\//)
    expect(mark.querySelector('img')?.getAttribute('src')).toMatch(/^\/provider\//)
    expect(within(source).getByTestId('song-source-terms').getAttribute('href')).toMatch(
      /^https:\/\/.*terms/,
    )
  })

  it('never says "round" or "кръг"', () => {
    expect(JSON.stringify(words)).not.toMatch(/round|кръг/i)
  })

  it('asks for no table', () => {
    draw(language, { picked: { providerRef: 'abc', title: 'Song A', artist: 'Artist A' } })
    expect(document.body.textContent).not.toMatch(/\btable\b|маса/i)
  })
})

describe('a venue that is not taking requests', () => {
  it('says so and offers no search, and keeps his own requests', () => {
    draw(LANGUAGES[0] as Language, {}, { ...STATE, door: 'closed', mine: [request()] })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.getByText(en.songGuest.closed.title)).toBeTruthy()
    expect(screen.getByTestId('song-request')).toBeTruthy()
  })
})
