// @vitest-environment jsdom
// The note for a request they joined (#784; D72, D105, D166). What is proved, in both languages: a paid
// join's note is drawn while the card step is open and gone for every ending; a free join draws its
// own note while waiting or with the DJ and none once played or ended; it is never drawn above a row
// that says nothing was taken; and no string says who asked first.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

const ID = 'sq_0123456789abcdefABCDEF'

const STATE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, greetingMinor: 400, currency: 'EUR' },
  greetings: true,
  freeGreetings: false,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

type Mine = SongsState['mine'][number]
/** A paid request at its card step. */
const paid = (over: Partial<Mine> = {}): Mine => ({
  id: ID as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  // Their own ask, which the request's kind is not once another guest has paid for the same song
  // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
  ownFree: over.isFree ?? false,
  status: 'requested',
  place: null,
  attachedToId: null,
  ahead: null,
  moneyState: 'awaiting_guest',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  moneyWasHeld: false,
  report: null,
  canReport: false,
  ...over,
})
const free = (over: Partial<Mine> = {}): Mine =>
  paid({ isFree: true, moneyState: null, amountMinor: 0, status: 'waiting', ...over })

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
  greetingWords: '',
  setGreetingWords: vi.fn(),
  orderGreeting: vi.fn(),
  ask: vi.fn(),
  asking: false,
  refusal: null,
  joined: ID,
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
  payment: null,
  ...over,
})

function draw(locale: Locale, one: Mine, over: Partial<SongsBinding> = {}) {
  render(
    <EditorialMarketSongs
      view={{ ...richView(), locale }}
      songs={binding({ state: { ...STATE, mine: [one] }, ...over })}
    />,
  )
}

const notes = () => screen.queryAllByRole('status').map((n) => n.textContent ?? '')

describe.each(LANGUAGES)('the joined note, in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine

  it('is drawn while the joined paid request is at the card step', () => {
    draw(locale, paid())
    expect(notes()).toContain(mine.joined)
  })

  it.each([
    [
      'the card form was abandoned',
      { status: 'released', moneyState: 'released', reason: 'card_not_completed' },
    ],
    ['the hold was refused', { status: 'refused', moneyState: 'released', reason: 'hold_refused' }],
    [
      'the same card was refused',
      { status: 'released', moneyState: 'released', reason: 'same_card' },
    ],
    [
      'the same card was refused and the hold is being let go',
      { status: 'waiting', moneyState: 'cancelling', reason: 'same_card' },
    ],
    ['it was withdrawn', { status: 'withdrawn', withdrawn: true, moneyState: 'released' }],
    ['the hold stands', { status: 'waiting', moneyState: 'held', moneyWasHeld: true }],
    ['it is with the DJ', { status: 'with_dj', moneyState: 'held', moneyWasHeld: true }],
    ['it was played', { status: 'played', moneyState: 'captured', moneyWasHeld: true }],
  ] as const)('is gone once %s', (_ending, over) => {
    draw(locale, paid(over))
    expect(notes()).not.toContain(mine.joined)
  })

  it('is never drawn beside a row that says nothing was taken', () => {
    draw(locale, paid({ status: 'released', moneyState: 'released', reason: 'same_card' }))
    expect(screen.getByTestId('song-request').textContent).toMatch(
      /nothing was taken|нищо не е взето/i,
    )
    expect(notes()).not.toContain(mine.joined)
  })

  it.each([['waiting'], ['with_dj']])('a free join draws its note while %s', (status) => {
    draw(locale, free({ status }))
    expect(notes()).toContain(mine.joined)
  })

  it.each([['played'], ['withdrawn'], ['not_played']])('a free join is gone once %s', (status) => {
    draw(locale, free({ status, withdrawn: status === 'withdrawn' }))
    expect(notes()).not.toContain(mine.joined)
  })

  it('is not drawn when the joined request is not among his read requests', () => {
    draw(locale, paid({ id: 'sq_ZZZZZZZZZZZZZZZZZZZZZZ' as Mine['id'] }))
    expect(notes()).not.toContain(mine.joined)
  })

  it('is not drawn while a song is picked', () => {
    draw(locale, paid(), {
      picked: { providerRef: 'p1', title: 'T', artist: 'A' } as SongsBinding['picked'],
    })
    expect(notes()).not.toContain(mine.joined)
  })

  it('never says who asked first', () => {
    expect(mine.joined).not.toMatch(/somebody else|друг вече/i)
  })
})

// The two lines that explain a join carry no price (D162, D197, D199, D200, #1013): the price is on
// the form and on the button, and "the same price" is untrue where the first asker asked free or the
// venue has re-priced since. A price word, a digit or a currency in either would bring that back.
describe.each(LANGUAGES)('the join lines name no price, in %s (#1013)', (_name, locale) => {
  const { decide, mine } = stringsFor(locale).songs
  const PRICE_TALK = /price|цена|цени|\d|€|\$|£|EUR|BGN|лв/i

  it.each([
    ['the same-song line on the form', decide.sameSong],
    ['the joined note above the row', mine.joined],
  ])('%s', (_line, text) => {
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toMatch(PRICE_TALK)
  })
})
