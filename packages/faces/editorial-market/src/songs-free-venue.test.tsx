// @vitest-environment jsdom
// The guest's song screen in a venue that has set no price, so every request it takes is free
// (#982, D196). The whole of this path was dormant until #982: the confirm panel returned nothing
// at all when `state.price` was null, so a guest searched, picked a song and the screen ended.
//
// What is held here, in both languages:
//
//   - the confirm panel is drawn, and it is the same step — one song, one send;
//   - **no amount anywhere on it**, and no card step, no hold wording and no address field: nothing
//     is taken, nothing is held, and the command keeps no address on a free row (D189 point 8a);
//   - **a greeting of either kind is offered only where the venue has given that kind away**: its
//     own switch, off by default (D196 on D169), read apart from the switch that takes the kind at
//     all. Where it is on the field names no amount and nothing is held; where it is off there is
//     no field, and the song is still one tap away;
//   - the room's list keeps the one thing still true of a free block: more guests move a song up
//     (D193), and no line in it says what a second ask costs;
//   - the report sheet on a free request offers no "money was taken" reason, because none can have
//     been;
//   - with a price set, every one of those is back as it was.
import {
  type Locale,
  type SongQueueView,
  type SongsBinding,
  type SongsState,
  stringsFor,
} from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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

const PRICED: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, freeGreetingMinor: 400, currency: 'EUR' },
  freeStandingGreetings: true,
  // The venue takes both kinds of greeting and has given neither away: off is the default (D196),
  // and the tests that are about giving a kind away turn on the one they mean.
  freeStandaloneGreetings: false,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

/**
 * The venue of D196: requests are on, the door is open and no price was ever set. `canPay` is false
 * on purpose — a venue that takes nothing needs no payment account, and the screen must not ask for
 * one.
 */
const FREE: SongsState = { ...PRICED, price: null, canPay: false }

const REQUEST = 'sq_0123456789abcdefABCDEF'

type Mine = SongsState['mine'][number]
const mineRequest = (over: Partial<Mine> = {}): Mine => ({
  id: REQUEST as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: true,
  // Their own ask, which the request's kind is not once another guest has paid for the same song
  // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
  ownFree: over.isFree ?? true,
  status: 'waiting',
  place: null,
  attachedToId: null,
  ahead: null,
  moneyState: null,
  reason: null,
  amountMinor: 0,
  currency: 'EUR',
  canWithdraw: true,
  withdrawn: false,
  moneyWasHeld: false,
  report: null,
  canReport: true,
  ...over,
})

const queueItem = (
  over: Partial<SongQueueView['waiting'][number]> = {},
): SongQueueView['waiting'][number] => ({
  id: 'sq_0123456789abcdefABCDEG',
  title: 'Song Q',
  artist: 'Artist Q',
  supporters: 2,
  place: null,
  name: null,
  mine: false,
  ...over,
})

const QUEUE: SongQueueView = {
  withDj: [],
  waiting: [queueItem()],
  waitingTotal: 1,
}

const PICKED = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }

function bind(over: Partial<SongsBinding> = {}): SongsBinding {
  return {
    stage: 'ready',
    state: FREE,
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
    withdraw: vi.fn(),
    withdrawing: null,
    queue: null,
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

function draw(locale: Locale, over: Partial<SongsBinding> = {}): void {
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={bind(over)} />)
}

describe.each(LANGUAGES)('a venue with no price, in %s (D196)', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('draws the confirm step for a picked song, with the free line and the free button', () => {
    draw(locale, { picked: PICKED })
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(panel.querySelector('.sg-chosen')?.textContent).toBe('Song A')
    expect(panel.querySelector('.sg-price')?.textContent).toBe(words.decide.free)
    expect(screen.getAllByRole('button').at(-1)?.textContent).toBe(words.decide.sendFree)
  })

  it('names no amount on the step, and offers no card, no hold and no address field', () => {
    draw(locale, { picked: PICKED })
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(panel.textContent ?? '').not.toMatch(MONEY)
    expect(screen.queryByTestId('hold-rule')).toBeNull()
    expect(screen.queryByTestId('song-card-form')).toBeNull()
    expect(screen.queryByLabelText(words.decide.emailLabel)).toBeNull()
    expect(panel.textContent ?? '').not.toContain(words.decide.emailHint)
  })

  it('says the same-song line in its free form: joining costs nothing either', () => {
    draw(locale, { picked: PICKED })
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(panel.textContent).toContain(words.decide.sameSongFree)
    expect(panel.textContent).not.toContain(words.decide.sameSong)
  })

  // A greeting is its own order (D203), so the song step carries none however freely this venue
  // gives greetings away. `FREE` has the giving-away switch off, which is a venue that takes
  // greetings and has given none away, so none is offered anywhere.
  it('offers no greeting on the song step, whatever the venue gives away', () => {
    draw(locale, { picked: PICKED, state: { ...FREE, freeStandaloneGreetings: true } })
    expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
    // The step itself is untouched: one song, one send, and a button that names no amount.
    expect(screen.getAllByRole('button').at(-1)?.textContent).toBe(words.decide.sendFree)
  })

  it('offers no greeting on its own either, for the same reason', () => {
    draw(locale)
    expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
    expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
  })

  // And the other way: the venue has given greetings away, so the panel is there and names no
  // amount.
  it('offers a greeting of its own once greetings are given away: its own words, no hold', () => {
    draw(locale, { state: { ...FREE, freeStandaloneGreetings: true } })
    const panel = screen.getByRole('region', { name: words.greetingOnly.title })
    expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
    expect(panel.textContent).toContain(words.greetingOnly.hintFree)
    expect(panel.textContent ?? '').not.toMatch(MONEY)
    expect(screen.queryByTestId('hold-rule')).toBeNull()
    expect(screen.getAllByRole('button').at(-1)?.textContent).toBe(words.greetingOnly.sendFree)
  })

  // The venue's own switch still holds the door shut: a venue that takes no greeting takes none
  // however freely it would have given one (D169 before D196).
  it('offers no greeting it does not take, even where it would have been free', () => {
    draw(locale, {
      state: { ...FREE, freeStandingGreetings: false, freeStandaloneGreetings: true },
    })
    expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
  })

  it('sends with no address typed and nothing to check, since there is no field', () => {
    const ask = vi.fn()
    draw(locale, { picked: PICKED, ask })
    const send = screen.getAllByRole('button').at(-1)
    if (send === undefined) throw new Error('the step has no send button')
    fireEvent.click(send)
    expect(ask).toHaveBeenCalledOnce()
  })

  // Belt and braces on the other half: a venue that has switched a greeting kind off takes none
  // whatever the price does. Both halves hold here, so neither test alone would catch the other
  // being dropped.
  it('offers no greeting on its own where the venue has switched those off', () => {
    draw(locale, { state: { ...FREE, freeStandingGreetings: false } })
    expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
    expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
  })

  it('offers the search although the venue can take no payment: nothing is paid here', () => {
    draw(locale)
    expect(screen.getByRole('region', { name: words.search.label })).toBeTruthy()
    // The sibling notice, which is still a real one: a venue with a price it cannot take a payment
    // for says so. The one that named a missing price is gone from the face and from `strings.ts`,
    // so there is nothing left to assert the absence of — the free line on the step above is what
    // says this venue is open for business.
    expect(screen.queryByText(words.cannotPay)).toBeNull()
  })

  it('keeps the queue’s line that is still true, and names no price in it', () => {
    draw(locale, { queue: QUEUE })
    const panel = screen.getByRole('region', { name: words.queue.title })
    expect(panel.textContent).toContain(words.queue.hintFree)
    expect(screen.queryByTestId('hold-rule')).toBeNull()
    expect(panel.textContent ?? '').not.toMatch(MONEY)
  })

  it('offers a second ask on a waiting free request, and never reads it as with the DJ', () => {
    // Every free request has a place of null (D165), so a row read by its place alone put the whole
    // of a price-less venue's queue in the DJ's set and took every second ask off it. Which list it
    // came from is what says where it is.
    draw(locale, { queue: QUEUE })
    const panel = screen.getByRole('region', { name: words.queue.title })
    expect(screen.getAllByTestId('queue-support')).toHaveLength(1)
    expect(panel.textContent).not.toContain(words.queue.withDj)
    // A count of guests, which is what orders the free block (D193); no place, because it has none.
    expect(panel.textContent).toContain(words.queue.wanted(2))
  })

  it('still says “with the DJ” for the request that is really with them', () => {
    const withDj = queueItem({ id: 'sq_0123456789abcdefABCDEH' })
    draw(locale, { queue: { withDj: [withDj], waiting: [], waitingTotal: 0 } })
    const panel = screen.getByRole('region', { name: words.queue.title })
    expect(panel.textContent).toContain(words.queue.withDj)
    expect(screen.queryAllByTestId('queue-support')).toHaveLength(0)
  })

  it('offers no money reason in the report of a free request: none can have been taken', () => {
    draw(locale, { state: { ...FREE, mine: [mineRequest()] } })
    fireEvent.click(screen.getByTestId('song-report-open'))
    const reasons = screen
      .getAllByTestId('song-report-reason')
      .map((button) => button.getAttribute('data-reason'))
    expect(reasons).not.toContain('money')
    expect(reasons).toContain('song')
  })
})

describe('a venue that has a price keeps the paid step (D162)', () => {
  const words = stringsFor('en_US').songs

  it('shows the amount, the hold rule and the address field, as before', () => {
    draw('en_US', { picked: PICKED, state: PRICED })
    const panel = screen.getByRole('region', { name: words.decide.title })
    const price = panel.querySelector('.sg-price')?.textContent ?? ''
    expect(price).not.toBe(words.decide.free)
    expect(price).toMatch(MONEY)
    expect(screen.getByTestId('hold-rule')).toBeTruthy()
    expect(screen.getByLabelText(words.decide.emailLabel)).toBeTruthy()
    expect(screen.getAllByRole('button').at(-1)?.textContent).toMatch(/5/)
  })

  it('keeps the queue’s priced line and its hold rule', () => {
    // A paid row (it has a place, D165), so nothing free is in play and the line is the priced one.
    // The amount a priced room names is on that row's own button now, not in the line (#992, D197).
    draw('en_US', { queue: { ...QUEUE, waiting: [queueItem({ place: 1 })] }, state: PRICED })
    const panel = screen.getByRole('region', { name: words.queue.title })
    expect(panel.textContent ?? '').toMatch(MONEY)
    expect(panel.textContent).toContain(words.queue.hintPriced)
    expect(panel.textContent).not.toContain(words.queue.hintMixed)
    // This state draws the greeting panel too, which carries a hold rule of its own: the one held
    // here is the list's.
    expect(panel.querySelector('[data-testid="hold-rule"]')).toBeTruthy()
  })

  // The free line is word for word the closing sentence of each priced line, so a guest meets the
  // same rule whichever one they read (the wording owner's own requirement, #992). Both lines and
  // both languages, read from the live strings so a mistyped one fails here.
  it('closes every priced line on the free line, word for word, in both languages', () => {
    for (const [, locale] of LANGUAGES) {
      const queue = stringsFor(locale).songs.queue
      expect(queue.hintPriced.endsWith(queue.hintFree)).toBe(true)
      expect(queue.hintMixed.endsWith(queue.hintFree)).toBe(true)
    }
  })
})
