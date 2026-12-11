// @vitest-environment jsdom
// The ended stage's headline for a FREE request (#767; D105, SR-9). What is proved, in both
// languages: a free request that ended keeps its own words and loses the money clause, for the
// four outcomes it can reach (`notInTime` since D193, #949), in both kinds; the WHOLE row is
// checked, not only the headline (the mistake #765 was corrected for); a paid row is untouched; and
// the one unreachable outcome has no free copy (`notCompleted`).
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
  moneyState: 'released',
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
  request({
    kind: 'greeting',
    title: null,
    artist: null,
    greeting: 'approved',
    amountMinor: 400,
    ...over,
  })
/** A free request: no payment, so no money state and no amount. */
const free = (over: Partial<Mine> = {}): Mine =>
  request({ isFree: true, moneyState: null, amountMinor: 0, reason: null, ...over })
const freeAlone = (over: Partial<Mine> = {}): Mine =>
  free({ kind: 'greeting', title: null, artist: null, greeting: 'approved', ...over })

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

/** The ended stage's one `.sg-place` line: the headline. */
const headline = (one: HTMLElement) => one.querySelector<HTMLElement>('.sg-place')

const OUTCOMES = [
  ['withdrawn', { status: 'withdrawn', reason: 'guest_withdrew' }],
  ['notPlayed', { status: 'not_played' }],
  ['nightEnded', { status: 'swept', reason: 'night_ended' }],
  ['notInTime', { status: 'released', reason: 'not_played_in_time' }],
] as const

const MONEY_CLAUSE = /nothing was taken|нищо не е взето/i

describe.each(LANGUAGES)('a free request that ended, in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine
  const songVerb = locale === 'en_US' ? 'played' : 'пусната'
  const greetingVerb = locale === 'en_US' ? 'read out' : 'прочетен'

  it.each(OUTCOMES)('%s, a song: the free word, no money clause', (outcome, over) => {
    const one = row(locale, free(over))
    expect(headline(one)?.textContent).toBe(mine.endedFree[outcome])
    expect(one.textContent).not.toMatch(MONEY_CLAUSE)
    expect(screen.queryByTestId('hold-released')).toBeNull()
  })

  it.each(OUTCOMES)(
    '%s, a greeting on its own: the free word, no song verb on the row',
    (outcome, over) => {
      const one = row(locale, freeAlone(over))
      const want =
        outcome === 'withdrawn' ? mine.endedFree.withdrawn : mine.greetingEndedFree[outcome]
      expect(headline(one)?.textContent).toBe(want)
      // The whole row, not the headline alone: the song's verb must stand nowhere on it.
      expect(one.textContent).not.toMatch(MONEY_CLAUSE)
      expect(one.textContent?.toLowerCase()).not.toContain(songVerb)
      if (outcome !== 'withdrawn') expect(one.textContent?.toLowerCase()).toContain(greetingVerb)
      expect(screen.queryByTestId('hold-released')).toBeNull()
    },
  )
})

describe.each(LANGUAGES)('a paid ended row is unchanged, in %s', (_name, locale) => {
  const strings = stringsFor(locale)
  const money = strings.services.songMoney
  const mine = strings.songs.mine
  const PAID = [
    ['notInTime', { reason: 'not_played_in_time' }],
    ['notPlayed', { status: 'not_played', reason: null }],
    ['withdrawn', { status: 'withdrawn', reason: 'guest_withdrew' }],
    ['notCompleted', { reason: 'card_not_completed' }],
    ['nightEnded', { status: 'swept', reason: 'night_ended' }],
  ] as const

  it.each(PAID)('%s, a song: the shared line, no free copy', (outcome, over) => {
    const one = row(locale, request(over))
    expect(headline(one)?.textContent).toBe(money[outcome])
    for (const line of [
      ...Object.values(mine.endedFree),
      ...Object.values(mine.greetingEndedFree),
    ]) {
      expect(headline(one)?.textContent).not.toBe(line)
    }
  })

  it.each(PAID)('%s, a greeting on its own: the #765 line', (outcome, over) => {
    const one = row(locale, alone(over))
    const own =
      outcome === 'notInTime' || outcome === 'notPlayed'
        ? mine.greetingEndedMoney[outcome]
        : money[outcome]
    expect(headline(one)?.textContent).toBe(own)
  })
})

describe('the free strings Menu design wrote (#767, D105)', () => {
  it('are these, character for character', () => {
    const en = stringsFor('en_US').songs.mine
    const bg = stringsFor('bg_BG').songs.mine
    expect(en.endedFree).toEqual({
      withdrawn: 'You took it back',
      notPlayed: 'Not played',
      nightEnded: 'Not played · the night ended',
      notInTime: 'Not played in time',
    })
    expect(en.greetingEndedFree).toEqual({
      notPlayed: 'Not read out',
      nightEnded: 'Not read out · the night ended',
      notInTime: 'Not read out in time',
    })
    expect(bg.endedFree).toEqual({
      withdrawn: 'Оттеглихте заявката',
      notPlayed: 'Не е пусната',
      nightEnded: 'Не е пусната · вечерта свърши',
      notInTime: 'Не е пусната навреме',
    })
    expect(bg.greetingEndedFree).toEqual({
      notPlayed: 'Не е прочетен',
      nightEnded: 'Не е прочетен · вечерта свърши',
      notInTime: 'Не е прочетен навреме',
    })
  })

  it.each(LANGUAGES)('%s: only the reachable outcomes have a free form', (_n, locale) => {
    const mine = stringsFor(locale).songs.mine
    expect(Object.keys(mine.endedFree).sort()).toEqual([
      'nightEnded',
      'notInTime',
      'notPlayed',
      'withdrawn',
    ])
    // "You took it back" serves both kinds, so the greeting set must not duplicate it.
    expect(Object.keys(mine.greetingEndedFree).sort()).toEqual([
      'nightEnded',
      'notInTime',
      'notPlayed',
    ])
    // A free request still has no payment, so this outcome stays unreachable and has no free copy.
    for (const dead of ['notCompleted']) {
      expect(Object.keys(mine.endedFree)).not.toContain(dead)
      expect(Object.keys(mine.greetingEndedFree)).not.toContain(dead)
    }
  })
})

describe.each([
  ['English', 'en_US', 'Not played in time', 'Not read out in time'],
  ['Bulgarian', 'bg_BG', 'Не е пусната навреме', 'Не е прочетен навреме'],
] as const)(
  'a free request the release time ended, in %s (D193, #949)',
  (_n, locale, song, own) => {
    const over = { status: 'released', reason: 'not_played_in_time' } as const

    it('reads the free headline and never the paid form with the money clause', () => {
      const one = row(locale, free(over))
      expect(headline(one)?.textContent).toBe(song)
      expect(one.textContent).not.toMatch(MONEY_CLAUSE)
      expect(screen.queryByTestId('hold-released')).toBeNull()
    })

    it('does the same for a greeting on its own', () => {
      const one = row(locale, freeAlone(over))
      expect(headline(one)?.textContent).toBe(own)
      expect(one.textContent).not.toMatch(MONEY_CLAUSE)
    })
  },
)
