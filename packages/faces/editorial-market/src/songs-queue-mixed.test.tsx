// @vitest-environment jsdom
// The room's list once free and paid requests stand in it together (#992, D162's second door, D197).
// What is held here, in both languages:
//
//   - **three lines above the list, not two:** no price set → the free line; a price with nothing
//     free in play → the priced line; a price with free requests in play → the mixed line. "In play"
//     is both halves of the owner's condition — a free row already waiting, *or* the door open with
//     none made yet, because a guest can still make one from the decide step;
//   - **a waiting free row says so** at a venue that has a price, where a paid row shows its place
//     (D165). It is the branch a with-DJ row never reaches: `place === null` means free in `waiting`
//     (D165) but *every* row under `with_dj`, paid ones included (D164), so folding the two tests
//     together would mark a paid song free. That is pinned here;
//   - **each join button says what that join costs:** tonight's price on a paid row (D197), "free"
//     on a free one, and the unchanged pair where the venue has set no price. The accessible name
//     opens with the visible label (WCAG 2.5.3), and no amount reaches a free row's button.
import {
  type Locale,
  type SongQueueView,
  type SongsBinding,
  type SongsState,
  songAmountText,
  stringsFor,
} from '@restro/shell'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

/** Anything that reads as money: a currency or a decimal amount. */
const MONEY = /€|EUR|\d+[.,]\d\d/

/** A venue with a price that has not opened the free option. */
const DOOR_SHUT: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, greetingMinor: 400, currency: 'EUR' },
  greetings: false,
  freeGreetings: false,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

/** The same venue with the second door open (D162). */
const DOOR_OPEN: SongsState = { ...DOOR_SHUT, freeRequests: true }

/** A venue that has set no price, where every request is free (D196). */
const NO_PRICE: SongsState = { ...DOOR_SHUT, price: null, canPay: false }

type Row = SongQueueView['waiting'][number]

const row = (over: Partial<Row> = {}): Row => ({
  id: 'sq_0123456789abcdefABCDEF',
  title: 'Song Q',
  artist: 'Artist Q',
  supporters: 2,
  place: null,
  name: null,
  mine: false,
  ...over,
})

/** A paid row: it has a place, which only a paid request does (D165). */
const PAID = row({ id: 'sq_0123456789abcdefABCDEG', title: 'Song P', artist: 'Artist P', place: 1 })

/** A free row: no place, in the waiting list, so it is free and nothing else (D165). */
const FREE = row({ id: 'sq_0123456789abcdefABCDEH', title: 'Song F', artist: 'Artist F' })

const queue = (over: Partial<SongQueueView> = {}): SongQueueView => ({
  withDj: [],
  waiting: [PAID],
  waitingTotal: 1,
  ...over,
})

function bind(over: Partial<SongsBinding> = {}): SongsBinding {
  return {
    stage: 'ready',
    state: DOOR_SHUT,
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
    queue: queue(),
    support: vi.fn(),
    supporting: null,
    priceChange: null,
    stepBack: vi.fn(),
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

/** Tonight's price as the screen writes it in that language. */
const tonight = (locale: Locale): string => songAmountText(500, 'EUR', locale)

describe.each(LANGUAGES)('the mixed queue, in %s (#992)', (_name, locale) => {
  const words = stringsFor(locale).songs
  const panel = (): HTMLElement => screen.getByRole('region', { name: words.queue.title })
  const joins = (): HTMLElement[] => screen.getAllByTestId('queue-support')

  it('says the free line where the venue has set no price', () => {
    draw(locale, { state: NO_PRICE, queue: queue({ waiting: [FREE] }) })
    expect(panel().textContent).toContain(words.queue.hintFree)
    expect(panel().textContent).not.toContain(words.queue.hintPriced)
    expect(panel().textContent).not.toContain(words.queue.hintMixed)
  })

  it('says the priced line where there is a price and nothing free is in play', () => {
    draw(locale)
    expect(panel().textContent).toContain(words.queue.hintPriced)
    expect(panel().textContent).not.toContain(words.queue.hintMixed)
  })

  it('says the mixed line where a free row is already waiting', () => {
    draw(locale, { queue: queue({ waiting: [PAID, FREE], waitingTotal: 2 }) })
    expect(panel().textContent).toContain(words.queue.hintMixed)
    expect(panel().textContent).not.toContain(words.queue.hintPriced)
  })

  // The half of the condition a simplification would drop: the door is open and nobody has made a
  // free request yet, so "paid go ahead of free" is the rule the guest is about to meet.
  it('says the mixed line with the door open although no free row has been made yet', () => {
    draw(locale, { state: DOOR_OPEN })
    expect(panel().textContent).toContain(words.queue.hintMixed)
    expect(panel().textContent).not.toContain(words.queue.hintPriced)
  })

  it('marks the waiting free row free, and gives the paid row its place', () => {
    draw(locale, { queue: queue({ waiting: [PAID, FREE], waitingTotal: 2 }) })
    expect(panel().textContent).toContain(words.queue.freeRow)
    expect(panel().textContent).toContain(words.queue.place(1))
  })

  // The defect the face's own structure prevents: a row with the DJ has no place either, whatever it
  // was asked at (D164), so a marker put on `place === null` alone would call a paid song free.
  it('never marks a row with the DJ free, although it has no place either', () => {
    draw(locale, { queue: queue({ withDj: [row({ place: null })], waiting: [], waitingTotal: 0 }) })
    expect(panel().textContent).toContain(words.queue.withDj)
    expect(panel().textContent).not.toContain(words.queue.freeRow)
    expect(screen.queryAllByTestId('queue-support')).toHaveLength(0)
  })

  it('marks no row free where the venue has set no price: there every row is free', () => {
    draw(locale, { state: NO_PRICE, queue: queue({ waiting: [FREE] }) })
    expect(panel().textContent).not.toContain(words.queue.freeRow)
  })

  it('names tonight’s price on a paid row’s button and “free” on a free row’s, spoken name too', () => {
    draw(locale, { queue: queue({ waiting: [PAID, FREE], waitingTotal: 2 }) })
    const [paid, free] = joins()
    expect(paid?.textContent).toBe(words.queue.supportPaid(tonight(locale)))
    expect(paid?.getAttribute('aria-label')).toBe(
      words.queue.supportSongPaid(PAID.title, PAID.artist, tonight(locale)),
    )
    expect(free?.textContent).toBe(words.queue.supportFree)
    expect(free?.getAttribute('aria-label')).toBe(
      words.queue.supportSongFree(FREE.title, FREE.artist),
    )
  })

  it('keeps the unchanged pair where the venue has set no price', () => {
    draw(locale, { state: NO_PRICE, queue: queue({ waiting: [FREE] }) })
    const [join] = joins()
    expect(join?.textContent).toBe(words.queue.support)
    expect(join?.getAttribute('aria-label')).toBe(words.queue.supportSong(FREE.title, FREE.artist))
  })

  // WCAG 2.5.3: the accessible name starts with the visible label, on both new pairs.
  it('opens each spoken name with the button’s own visible label', () => {
    const price = tonight(locale)
    expect(
      words.queue
        .supportSongPaid(PAID.title, PAID.artist, price)
        .startsWith(words.queue.supportPaid(price)),
    ).toBe(true)
    expect(
      words.queue.supportSongFree(FREE.title, FREE.artist).startsWith(words.queue.supportFree),
    ).toBe(true)
  })

  it('puts no amount on a free row’s button, in a pattern that catches the paid one', () => {
    draw(locale, { queue: queue({ waiting: [PAID, FREE], waitingTotal: 2 }) })
    const [paid, free] = joins()
    // The pattern is the real thing: it matches the paid button in this same run, so the absence
    // below is the free button's and not a regex that matches nothing.
    expect(paid?.textContent ?? '').toMatch(MONEY)
    expect(free?.textContent ?? '').not.toMatch(MONEY)
    expect(free?.getAttribute('aria-label') ?? '').not.toMatch(MONEY)
  })
})

// The hold rule is a statement about money held, so it shows only while a paid join button is on
// screen: a waiting row that has a place, is not the guest's own, and is not with the DJ (#1020).
describe.each(LANGUAGES)('the queue’s hold rule, in %s (#1020)', (_name, locale) => {
  const words = stringsFor(locale).songs
  const panel = (): HTMLElement => screen.getByRole('region', { name: words.queue.title })
  const holdRule = (): Element | null => panel().querySelector('[data-testid="hold-rule"]')

  it('shows the rule on a mixed list, where a paid row can be joined', () => {
    draw(locale, { queue: queue({ waiting: [PAID, FREE], waitingTotal: 2 }) })
    expect(holdRule()?.textContent).toBe(words.hold.rule(90))
  })

  it('leaves the rule off where every joinable row is free', () => {
    draw(locale, { queue: queue({ waiting: [FREE], waitingTotal: 1 }) })
    expect(screen.getAllByTestId('queue-support')).toHaveLength(1)
    expect(holdRule()).toBeNull()
  })

  // A naive `some((i) => i.place !== null)` shows the rule here although the one paid row has no
  // button: it is the guest's own.
  it('leaves the rule off where the only paid row is the guest’s own', () => {
    draw(locale, { queue: queue({ waiting: [{ ...PAID, mine: true }, FREE], waitingTotal: 2 }) })
    expect(holdRule()).toBeNull()
  })

  it('leaves the rule off at a venue with no price, as before', () => {
    draw(locale, { state: NO_PRICE, queue: queue({ waiting: [FREE] }) })
    expect(holdRule()).toBeNull()
  })

  // A paid row with the DJ is offered no button, so it is not a paid join either.
  it('does not count a paid row with the DJ', () => {
    draw(locale, {
      queue: queue({ withDj: [row({ place: 1 })], waiting: [FREE], waitingTotal: 1 }),
    })
    expect(holdRule()).toBeNull()
  })
})
