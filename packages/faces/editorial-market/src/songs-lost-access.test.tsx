// @vitest-environment jsdom
// A payment Restro lost access to (#1290). Where the card will not be charged, the request keeps
// its place or says how it ended, and the bank lets the hold go: the row never says Restro released
// it. Where nobody can say whether the payment was taken, the row says so, claims neither, and sends
// the guest to the staff. The hold's rule is never drawn beside either.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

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
  status: 'released',
  place: null,
  attachedToId: null,
  ahead: null,
  moneyState: 'held',
  reason: 'not_played_in_time',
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
  request({ kind: 'greeting', title: null, artist: null, ...over })

const binding = (one: Mine): SongsBinding =>
  ({
    stage: 'ready',
    state: { ...STATE, mine: [one] },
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
  }) as SongsBinding

function draw(locale: Locale, one: Mine): HTMLElement {
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={binding(one)} />)
  return screen.getByTestId('song-request')
}

/** The words as they were confirmed on the ticket, written out so a changed string fails here. */
const CONFIRMED = {
  en_US: {
    played: 'Played · we couldn’t confirm whether the payment was taken',
    readOut: 'Read out · we couldn’t confirm whether the payment was taken',
    unconfirmed: 'We couldn’t confirm whether the payment was taken',
    notCharged: 'Your card will not be charged. Any amount your bank reserved will be released.',
    bankReleases: 'Any amount your bank reserved will be released.',
    askStaff: 'If you have a question, ask the staff.',
  },
  bg_BG: {
    played: 'Пусната · не успяхме да потвърдим дали плащането е взето',
    readOut: 'Прочетен · не успяхме да потвърдим дали плащането е взето',
    unconfirmed: 'Не успяхме да потвърдим дали плащането е взето',
    notCharged:
      'Картата ви няма да бъде таксувана. Ако банката е запазила сума, тя ще бъде освободена.',
    bankReleases: 'Ако банката е запазила сума, тя ще бъде освободена.',
    askStaff: 'Ако имате въпрос, попитайте персонала.',
  },
} as const

describe.each([
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
] as const)('a payment Restro lost access to, in %s', (_n, locale) => {
  const { services, songs } = stringsFor(locale)
  const { mine } = songs
  const money = services.songMoney
  const said = CONFIRMED[locale]

  /** The row's own lines under its title, in order. */
  const lines = (one: Mine): readonly string[] =>
    [...draw(locale, one).querySelectorAll('p')]
      .map((line) => line.textContent ?? '')
      .filter((line) => ![one.title, one.artist, mine.greetingTitle].includes(line))

  const lost = (make: typeof request, over: Partial<Mine>) =>
    lines(make({ moneyState: 'not_charged', ...over }))
  const unknown = (make: typeof request, over: Partial<Mine>) =>
    lines(make({ moneyState: 'outcome_unknown', reason: null, ...over }))

  it('keeps the place of a request that goes on, with the card line in place of the hold’s rule', () => {
    const going = { status: 'waiting', place: 3, reason: null } as const
    expect(lost(request, going)).toEqual([mine.place(3), said.notCharged])
    cleanup()
    expect(lost(request, { ...going, status: 'with_dj' })).toEqual([mine.withDj, said.notCharged])
    cleanup()
    expect(lost(alone, { ...going, place: null })).toEqual([mine.greetingWaiting, said.notCharged])
  })

  it('leaves the hold’s release to the bank once the request is over', () => {
    const over = [
      [request, { status: 'played', reason: null }, money.playedNotTaken],
      [alone, { status: 'played', reason: null }, mine.greetingMoney.playedNotTaken],
      [request, {}, money.notInTime],
      [alone, {}, mine.greetingEndedMoney.notInTime],
      [request, { status: 'not_played', reason: null }, money.notPlayed],
      [request, { status: 'swept', reason: 'night_ended' }, money.nightEnded],
      [
        request,
        { status: 'withdrawn', reason: 'guest_withdrew', withdrawn: true },
        money.withdrawn,
      ],
      [request, { reason: 'same_card' }, money.sameCard],
      [request, { reason: null }, money.notCompleted],
      [alone, { reason: null }, money.notCompleted],
    ] as const
    for (const [make, change, headline] of over) {
      expect(lost(make, change)).toEqual([headline, said.bankReleases])
      cleanup()
    }
  })

  it('promises nothing of the bank where the hold never stood', () => {
    expect(lost(request, { reason: null, moneyWasHeld: false })).toEqual([money.notCompleted])
  })

  it('says it cannot confirm the payment, and sends the guest to the staff', () => {
    expect(unknown(request, { status: 'played' })).toEqual([said.played, said.askStaff])
    cleanup()
    expect(unknown(alone, { status: 'played' })).toEqual([said.readOut, said.askStaff])
    for (const make of [request, alone]) {
      for (const status of ['waiting', 'released'] as const) {
        cleanup()
        expect(unknown(make, { status })).toEqual([said.unconfirmed, said.askStaff])
      }
    }
  })

  it('offers no way back out of a request that is already over for this guest', () => {
    const one = draw(
      locale,
      request({
        status: 'waiting',
        moneyState: 'outcome_unknown',
        reason: null,
        canWithdraw: true,
      }),
    )
    expect(one.textContent).not.toContain(mine.withdraw)
  })

  it('says nothing of money to a guest whose own ask was free', () => {
    const free = { ownFree: true, moneyState: null, moneyWasHeld: false, reason: null } as const
    expect(lines(request({ ...free, status: 'waiting', place: 3 }))).toEqual([mine.place(3)])
  })
})
