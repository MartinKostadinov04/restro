// @vitest-environment jsdom
// The release sub-line while the release is still being made (#770). The request has ended and its
// payment is `held` or `cancelling`: the sub-line says the release is in progress, in the same
// sentence the finished form uses, and never says it is done. The headline is true throughout and is
// the same in every payment state. Free requests have no sub-line in any state.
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
  status: 'released',
  place: null,
  greeting: null,
  greetingResent: false,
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
  request({ kind: 'greeting', title: null, artist: null, greeting: 'approved', ...over })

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
  }) as SongsBinding

function draw(locale: Locale, one: Mine): HTMLElement {
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={binding(one)} />)
  return screen.getByTestId('song-request')
}

const DONE_WORDS: Partial<Record<Locale, readonly string[]>> = {
  en_US: ['we released', 'has been released'],
  bg_BG: ['освободихме', 'е освободена'],
}

describe.each(LANGUAGES)('an ended request whose release is in progress, in %s', (_n, locale) => {
  const mine = stringsFor(locale).songs.mine
  const minutes = STATE.releaseMinutes

  const SUBLINES = [
    [
      'song, not in time',
      request,
      {},
      mine.releasingNotInTime(minutes),
      mine.releasedNotInTime(minutes),
    ],
    [
      'greeting alone, not in time',
      alone,
      {},
      mine.greetingReleasingNotInTime(minutes),
      mine.greetingReleasedNotInTime(minutes),
    ],
    [
      'both kinds, not played',
      request,
      { status: 'not_played', reason: null },
      mine.releasing,
      mine.released,
    ],
    [
      'both kinds, withdrawn',
      alone,
      { status: 'withdrawn', reason: 'guest_withdrew', withdrawn: true },
      mine.releasing,
      mine.released,
    ],
  ] as const

  for (const moneyState of ['held', 'cancelling'] as const) {
    it.each(SUBLINES)(
      `${moneyState}: %s shows the pending form`,
      (_c, make, over, pending, done) => {
        const one = draw(locale, make({ ...over, moneyState }))
        const line = screen.getByTestId('hold-released')
        expect(line.textContent).toBe(pending)
        expect(line.hasAttribute('role')).toBe(false)
        expect(one.textContent).not.toContain(done)
        for (const word of DONE_WORDS[locale] ?? []) expect(one.textContent).not.toContain(word)
      },
    )
  }

  it.each(SUBLINES)('released: %s shows the finished form', (_c, make, over, _pending, done) => {
    draw(locale, make({ ...over, moneyState: 'released' }))
    expect(screen.getByTestId('hold-released').textContent).toBe(done)
  })

  it('the headline is the same whether the release is pending or done', () => {
    const headline = (state: string) => {
      const one = draw(locale, request({ moneyState: state }))
      const text = one.querySelector('.sg-place')?.textContent
      cleanup()
      return text
    }
    expect(headline('held')).toBe(headline('released'))
    expect(headline('cancelling')).toBe(headline('released'))
  })

  // The commonest abandonment: the guest opened the card form and never finished it. The worker
  // then releases that payment through the same step as a real hold, so it reads `released` (or
  // `cancelling` on the way) afterwards: only the Log's word that a hold stood tells the two apart.
  it.each([
    ['awaiting_guest, released, card never completed', 'released', 'card_not_completed'],
    ['awaiting_guest, released after the ninety minutes', 'released', 'not_played_in_time'],
    ['priced, cancelling, hold_unknown', 'cancelling', 'hold_unknown'],
    ['cancelling with no held event', 'cancelling', 'not_played_in_time'],
    ['awaiting_guest, left open when the night ended', 'awaiting_guest', 'night_ended'],
    ['no payment row at all', null, 'not_played_in_time'],
  ] as const)(
    'never held (%s): no sub-line, and the headline says the payment was not completed (#774)',
    (_c, moneyState, reason) => {
      const status = reason === 'night_ended' ? 'swept' : 'released'
      const one = draw(locale, request({ status, reason, moneyState, moneyWasHeld: false }))
      // The headline and the sub-line answer from the same fact: no hold stood, so no release is
      // claimed and the request is not said to have waited its turn.
      expect(screen.queryByTestId('hold-released')).toBeNull()
      expect(one.querySelector('.sg-place')?.textContent).toBe(
        stringsFor(locale).services.songMoney.notCompleted,
      )
    },
  )

  it('a hold the Log says stood: cancelling is pending, released is done', () => {
    draw(locale, request({ moneyState: 'cancelling', moneyWasHeld: true }))
    expect(screen.getByTestId('hold-released').textContent).toBe(mine.releasingNotInTime(minutes))
    cleanup()
    draw(locale, request({ moneyState: 'released', moneyWasHeld: true }))
    expect(screen.getByTestId('hold-released').textContent).toBe(mine.releasedNotInTime(minutes))
  })

  it.each(['held', 'cancelling', 'released'])(
    'a free request has no sub-line (%s)',
    (moneyState) => {
      draw(locale, request({ isFree: true, moneyState }))
      expect(screen.queryByTestId('hold-released')).toBeNull()
    },
  )
})
