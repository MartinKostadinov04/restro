// @vitest-environment jsdom
// The played stage's money line (#762; D105, D72, D163). What is proved, in both languages:
//   - a paid song that played says its money (paid, being processed, nothing was taken) and a free
//     one says none: the free request's null payment must never read as "being processed";
//   - the money line REPLACES the headline ("Played" / "Read out"), it does not join it;
//   - a greeting on its own is read out, not played, and has its own three lines;
//   - the row has one live region, whose text changes;
//   - the headline and the lines under it read one outcome (a `cancelling` request).
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, render, screen, within } from '@testing-library/react'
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
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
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
  status: 'played',
  place: null,
  greeting: null,
  greetingResent: false,
  ahead: null,
  moneyState: 'captured',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  moneyWasHeld: true,
  report: null,
  canReport: false,
  ...over,
})
const alone = (over: Partial<Mine> = {}): Mine =>
  request({
    kind: 'greeting',
    title: null,
    artist: null,
    greeting: 'approved',
    amountMinor: 400,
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

function row(locale: Locale, one: Mine): HTMLElement {
  render(
    <EditorialMarketSongs
      view={{ ...richView(), locale }}
      songs={binding({ state: { ...STATE, mine: [one] } })}
    />,
  )
  return screen.getByTestId('song-request')
}

const count = (text: string, part: string) => text.split(part).length - 1

/** The three paid cases of a played request: captured, still in flight, never taken. */
const CASES = [
  ['paid', { moneyState: 'captured' }, 'taken'],
  ['being processed', { moneyState: 'held' }, 'settling'],
  ['never taken', { moneyState: 'released', reason: 'capture_refused' }, 'playedNotTaken'],
] as const

describe.each(LANGUAGES)('a played song’s money line in %s', (_name, locale) => {
  const strings = stringsFor(locale)
  const money = strings.services.songMoney
  const played = strings.songs.mine.played
  const word = locale === 'en_US' ? 'Played' : 'Пусната'

  it.each(CASES)(
    'paid, %s: the money line stands in place of the headline',
    (_c, over, outcome) => {
      const one = row(locale, request(over))
      expect(one.textContent).toContain(money[outcome])
      expect(one.textContent).not.toContain(played)
      expect(count(one.textContent ?? '', word)).toBe(1)
      expect(within(one).getAllByRole('status')).toHaveLength(1)
      expect(within(one).getByRole('status').textContent).toBe(money[outcome])
    },
  )

  it('free: keeps the headline and draws no money line at all', () => {
    const one = row(locale, request({ isFree: true, moneyState: null, amountMinor: 0 }))
    expect(within(one).getByRole('status').textContent).toBe(played)
    for (const line of [money.settling, money.taken, money.playedNotTaken]) {
      expect(one.textContent).not.toContain(line)
    }
    expect(within(one).getAllByRole('status')).toHaveLength(1)
  })
})

describe.each(LANGUAGES)('a greeting on its own, read out, in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine
  const word = locale === 'en_US' ? 'Read out' : 'Прочетен'
  const lines = mine.greetingMoney

  it.each(CASES)(
    'paid, %s: the money line replaces "read out your greeting"',
    (_c, over, outcome) => {
      const one = row(locale, alone(over))
      expect(screen.getByTestId('greeting-line').textContent).toBe(lines[outcome])
      expect(one.textContent).not.toContain(mine.greetingRead)
      expect(one.textContent).not.toContain(mine.played)
      expect(count(one.textContent ?? '', word)).toBe(1)
      expect(within(one).getAllByRole('status')).toHaveLength(1)
    },
  )

  it('free: keeps the greeting line and draws no money line', () => {
    const one = row(locale, alone({ isFree: true, moneyState: null, amountMinor: 0 }))
    expect(screen.getByTestId('greeting-line').textContent).toBe(mine.greetingRead)
    for (const line of Object.values(lines)) expect(one.textContent).not.toContain(line)
    expect(within(one).getAllByRole('status')).toHaveLength(1)
  })

  it('has its own words, not the song’s', () => {
    for (const line of Object.values(lines)) {
      expect(line).not.toContain(locale === 'en_US' ? 'Played' : 'Пусната')
    }
  })
})

describe.each(LANGUAGES)('a request whose hold is being let go, in %s', (_name, locale) => {
  const strings = stringsFor(locale)

  it('reads headline and explanation from one outcome (cancelling)', () => {
    const one = row(
      locale,
      request({ status: 'waiting', moneyState: 'cancelling', canWithdraw: false }),
    )
    // `songStage` reads a cancelling hold as ended with the release in progress (#770): the line is
    // the release's, never the held one, and never says the hold was let go before it was.
    expect(one.textContent).toContain(strings.services.songMoney.notPlayed)
    expect(one.textContent).not.toContain(strings.services.songMoney.held)
    expect(screen.getByTestId('hold-released').textContent).toBe(strings.songs.mine.releasing)
  })
})
