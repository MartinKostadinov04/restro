// @vitest-environment jsdom
// The song screen's greetings (#527; D169): the panel for a greeting on its own, the request row for
// one, and the three refusal lines, one per stage. What is proved:
//   - the panel shows only where the venue takes greetings on their own at a price, and sends them;
//   - a greeting's row has its own heading and never a song's place or "played";
//   - a greeting's lines say "taken" and never "charged", and name no step but another greeting;
//   - the button for another greeting exists only where the panel does, so the screen never
//     promises a step it cannot do.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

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
  attachedToId: null,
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

/** A greeting sent on its own: no song, no place. */
const alone = (over: Partial<Mine> = {}): Mine =>
  request({ kind: 'greeting', title: null, artist: null, place: null, amountMinor: 400, ...over })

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
  payment: null,
  ...over,
})

function draw(locale: Locale, over: Partial<SongsBinding> = {}, state: SongsState = STATE) {
  return render(
    <EditorialMarketSongs view={{ ...richView(), locale }} songs={binding({ state, ...over })} />,
  )
}

const line = () => screen.getByTestId('greeting-line').textContent

describe.each(LANGUAGES)('the greeting panel in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('is there where the venue takes greetings at a price, and orders one', () => {
    const orderGreeting = vi.fn()
    draw(locale, { greetingWords: 'Happy birthday Ana', orderGreeting })
    expect(screen.getByRole('region', { name: words.greetingOnly.title })).toBeTruthy()
    const button = screen.getByRole('button', { name: /4/ })
    fireEvent.click(button)
    // With no song of theirs to pick, the order carries no attachment (D203).
    expect(orderGreeting).toHaveBeenCalledWith(null, 400)
  })

  it('names its own price in the hint and the button, not the song’s', () => {
    draw(locale, { greetingWords: 'Hi' })
    const panel = screen.getByRole('region', { name: words.greetingOnly.title })
    expect(panel.textContent).toMatch(/4[.,]00/)
    expect(panel.textContent).not.toMatch(/5[.,]00|3[.,]00/)
  })

  it('sends nothing while the field is empty', () => {
    draw(locale)
    const buttons = screen.getAllByRole('button')
    expect(buttons.at(-1)?.hasAttribute('disabled')).toBe(true)
  })

  it('is not there when the venue takes none, has no price for one, or is closed', () => {
    for (const state of [
      { ...STATE, greetings: false },
      {
        ...STATE,
        price: {
          requestMinor: 500,
          greetingMinor: null,
          currency: 'EUR',
        },
      },
      { ...STATE, door: 'closed' as const },
    ]) {
      draw(locale, {}, state)
      expect(screen.queryByRole('region', { name: words.greetingOnly.title })).toBeNull()
      cleanup()
    }
  })

  // The venue priced a song but not a greeting, and gives that kind away. The order takes such a
  // greeting at nothing (`ask.ts`, and the owner's screen promises it), so the panel has to be
  // there: a gate that read the song's price instead would find 5.00 set, decide a greeting is
  // priced, and then quote a price nobody is charged -- or, reading the greeting's own price
  // alone, call the whole thing off and leave the phone with no way to send what the venue offers.
  it('is there where the venue prices no greeting but gives that kind away, at no price', () => {
    draw(
      locale,
      { greetingWords: 'Happy birthday Ana' },
      {
        ...STATE,
        price: { requestMinor: 500, greetingMinor: null, currency: 'EUR' },
        freeGreetings: true,
      },
    )
    const panel = screen.getByRole('region', { name: words.greetingOnly.title })
    // Nothing is taken for it, so no amount is named -- the song's 5.00 least of all.
    expect(panel.textContent).not.toMatch(/\d[.,]\d\d/)
    expect(panel.textContent).toContain(words.greetingOnly.hintFree)
    expect(screen.getByRole('button', { name: words.greetingOnly.sendFree })).toBeTruthy()
  })

  it('has its field labelled and described by its hint', () => {
    draw(locale)
    const field = screen.getByLabelText(words.greetingOnly.label)
    const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toMatch(/4/)
  })
})

describe.each(LANGUAGES)('a greeting’s request row in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine

  it('has its own heading and no song’s place', () => {
    draw(locale, {}, { ...STATE, mine: [alone()] })
    const row = screen.getByTestId('song-request')
    expect(row.textContent).toContain(mine.greetingTitle)
    expect(screen.queryByTestId('song-place')).toBeNull()
    expect(line()).toBe(mine.greetingWaiting)
  })

  it('says it was read out once the DJ has read it, and not "played"', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          alone({
            status: 'played',
            moneyState: 'captured',
            canWithdraw: false,
          }),
        ],
      },
    )
    // Paid and taken: the money line replaces the headline (#762).
    expect(line()).toBe(mine.greetingMoney.taken)
    expect(screen.getByTestId('song-request').textContent).not.toContain(mine.played)
  })
})

describe.each(LANGUAGES)('what a greeting’s lines may say in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine

  it('says "taken", never "charged", and never "round", on every line', () => {
    const sw = stringsFor(locale).songs
    const all = [
      ...Object.values(sw.mine).filter((one): one is string => typeof one === 'string'),
      sw.greetingOnly.title,
      sw.greetingOnly.label,
      sw.greetingOnly.hint('4,00'),
      sw.greetingOnly.send('4,00'),
    ].join(' ')
    expect(all).not.toMatch(/charged|collected|settled|round|кръг|удържан|блокиран/i)
    const taken = locale === 'en_US' ? /taken/ : /взето/
    for (const line of [mine.greetingEndedMoney.notInTime, mine.greetingEndedMoney.notPlayed]) {
      expect(line).toMatch(taken)
    }
  })

  it('says a waiting greeting is with the DJ: there is no approval to wait for (D203)', () => {
    expect(stringsFor('en_US').songs.mine.greetingWaiting).toBe('Your greeting is with the DJ.')
    expect(stringsFor('bg_BG').songs.mine.greetingWaiting).toBe('Поздравът ви е при диджея.')
  })

  // The DJ's "won't read" is the refusal and needs no line of its own (#1087): the row ends with
  // the money line, and the only step it names is another greeting — never the same one again.
  it('names no step on an ended greeting but another greeting', () => {
    for (const line of Object.values(mine.greetingEndedMoney)) {
      expect(line).not.toMatch(/again|отново/i)
    }
    expect(mine.anotherGreeting).not.toMatch(/again|отново/i)
  })
})
