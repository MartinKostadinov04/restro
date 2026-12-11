// @vitest-environment jsdom
// The ended stage's money line for a greeting on its own (#765; D105, D163). What is proved, in
// both languages:
//   - the two outcomes whose song words say "played" read in the greeting's own words: a поздрав is
//     read out, not played, and it is masculine, so the feminine song line is wrong twice over;
//   - the release sub-line under the headline reads the greeting's words too, and the whole row is
//     checked for the song's verb, not just the headline: the first cut of this test checked only
//     the headline and the sub-line underneath it still said "Не беше пусната";
//   - the other release sub-line (`released`) is about the sum throughout, so it stays shared;
//   - the other three ended outcomes (`withdrawn`, `notCompleted`, `nightEnded`) stay the shared
//     ones: they speak of the guest's act, the payment or the night, and are true of both kinds, so
//     this ticket must not duplicate them;
//   - a song's ended lines are untouched, so the greeting's words cannot leak onto a song's row;
//   - a refused greeting on its own shows NO money line at all (settled on #527, the condition at
//     `songs.tsx`'s ended branch): "Не е прочетен" never stands above "Диджеят не прие поздрава ви";
//   - the release sub-line still says a release, never a refund (row 1.18).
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

/** The ended stage's one `.sg-place` line: the headline money word. */
const moneyLine = (one: HTMLElement) => one.querySelector<HTMLElement>('.sg-place')

/**
 * The two outcomes this ticket gives the greeting its own words for. The sweep settles an expired
 * request to `released` with `not_played_in_time`; the DJ's "not read out" button writes
 * `not_played`.
 */
const OWN_WORDS = [
  ['the ninety minutes passed', { reason: 'not_played_in_time' }, 'notInTime'],
  ['the DJ marked it not read out', { status: 'not_played', reason: null }, 'notPlayed'],
] as const

/** The three that speak of his act, the payment or the night: already true of either kind. */
const SHARED = [
  ['withdrawn', { status: 'withdrawn', reason: 'guest_withdrew' }, 'withdrawn'],
  ['notCompleted', { reason: 'card_not_completed' }, 'notCompleted'],
  ['nightEnded', { status: 'swept', reason: 'night_ended' }, 'nightEnded'],
] as const

describe.each(LANGUAGES)('a greeting on its own that ended, in %s', (_name, locale) => {
  const strings = stringsFor(locale)
  const mine = strings.songs.mine
  const money = strings.services.songMoney
  /**
   * The song's verb, in the feminine. It must stand nowhere on the row — not in the headline and
   * not in the release sub-line beneath it, which carried it too until the sub-line got its own
   * wording. Checking the whole row, not the one line, is what catches the next one of these.
   */
  const songWord = locale === 'en_US' ? 'played' : 'пусната'

  it.each(OWN_WORDS)('%s: the line is the greeting’s, not the song’s', (_c, over, outcome) => {
    const one = row(locale, alone(over))
    expect(moneyLine(one)?.textContent).toBe(mine.greetingEndedMoney[outcome])
    expect(one.textContent).not.toContain(money[outcome])
    expect(one.textContent?.toLowerCase()).not.toContain(songWord)
  })

  it.each(SHARED)('%s: keeps the shared line, no greeting copy of it', (_c, over, outcome) => {
    const one = row(locale, alone(over))
    expect(moneyLine(one)?.textContent).toBe(money[outcome])
    expect(Object.keys(mine.greetingEndedMoney)).not.toContain(outcome)
  })

  it('still says the hold was let go, in the greeting’s words, never that money is coming back', () => {
    const one = row(locale, alone({ reason: 'not_played_in_time' }))
    expect(screen.getByTestId('hold-released').textContent).toBe(
      mine.greetingReleasedNotInTime(STATE.releaseMinutes),
    )
    expect(one.textContent).not.toContain(mine.releasedNotInTime(STATE.releaseMinutes))
    expect(one.textContent).not.toMatch(/refund|back to your card|възстанов|връщ/i)
  })

  it('marked not read out: keeps the shared release sub-line, which is about the sum', () => {
    const one = row(locale, alone({ status: 'not_played', reason: null }))
    expect(screen.getByTestId('hold-released').textContent).toBe(mine.released)
    expect(one.textContent?.toLowerCase()).not.toContain(songWord)
  })

  it('refused: no money line at all, only the refusal (#527)', () => {
    const one = row(
      locale,
      alone({ greeting: 'refused', status: 'refused', reason: 'greeting_refused' }),
    )
    expect(moneyLine(one)).toBeNull()
    // The venue takes free-standing greetings here, so the refusal is the one that names the
    // re-send; either way it is the refusal alone on the row.
    expect(screen.getByTestId('greeting-line').textContent).toBe(mine.greetingRefusedAloneRetry)
    for (const line of Object.values(mine.greetingEndedMoney)) {
      expect(one.textContent).not.toContain(line)
    }
    expect(screen.queryByTestId('hold-released')).toBeNull()
  })
})

describe.each(LANGUAGES)('a song that ended keeps its own words, in %s', (_name, locale) => {
  const strings = stringsFor(locale)
  const money = strings.services.songMoney
  const greetingLines = strings.songs.mine.greetingEndedMoney

  it.each([...OWN_WORDS, ...SHARED])('%s: the shared line, unchanged', (_c, over, outcome) => {
    const one = row(locale, request(over))
    expect(moneyLine(one)?.textContent).toBe(money[outcome])
    for (const line of Object.values(greetingLines)) {
      expect(one.textContent).not.toContain(line)
    }
  })

  it('let go by the release rule: keeps the song’s release sub-line', () => {
    const one = row(locale, request({ reason: 'not_played_in_time' }))
    const mine = strings.songs.mine
    expect(screen.getByTestId('hold-released').textContent).toBe(
      mine.releasedNotInTime(STATE.releaseMinutes),
    )
    expect(one.textContent).not.toContain(mine.greetingReleasedNotInTime(STATE.releaseMinutes))
  })
})

describe.each(LANGUAGES)(
  'a paid request whose card step was never finished, in %s (#774)',
  (_name, locale) => {
    const strings = stringsFor(locale)
    const money = strings.services.songMoney
    const never = { moneyWasHeld: false }

    it.each([
      ['the ninety minutes ran out', { reason: 'not_played_in_time' }],
      ['the night’s sweep ended it', { status: 'swept', reason: 'night_ended' }],
    ] as const)('%s: reads the payment line, never that it waited its turn', (_c, over) => {
      const one = row(locale, request({ ...never, ...over }))
      expect(moneyLine(one)?.textContent).toBe(money.notCompleted)
      expect(one.textContent).not.toContain(money.notInTime)
      expect(one.textContent).not.toContain(money.nightEnded)
      // #773: no release was made, so no release is claimed.
      expect(screen.queryByTestId('hold-released')).toBeNull()
    })

    it('the same on a greeting on its own, in the shared words', () => {
      const one = row(locale, alone({ ...never, reason: 'not_played_in_time' }))
      expect(moneyLine(one)?.textContent).toBe(money.notCompleted)
      expect(screen.queryByTestId('hold-released')).toBeNull()
    })

    it('a hold that really stood keeps the waited-its-turn headline', () => {
      const one = row(locale, request({ moneyWasHeld: true, reason: 'not_played_in_time' }))
      expect(moneyLine(one)?.textContent).toBe(money.notInTime)
    })

    it('a free request never reads the payment line', () => {
      const one = row(
        locale,
        request({ isFree: true, moneyState: null, amountMinor: 0, moneyWasHeld: false }),
      )
      expect(one.textContent).not.toContain(money.notCompleted)
    })
  },
)

describe('the strings Menu design wrote (#765, D105)', () => {
  it('the two money lines are these, character for character', () => {
    expect(stringsFor('en_US').songs.mine.greetingEndedMoney).toEqual({
      notInTime: 'Not read out in time · nothing was taken',
      notPlayed: 'Not read out · nothing was taken',
    })
    expect(stringsFor('bg_BG').songs.mine.greetingEndedMoney).toEqual({
      notInTime: 'Не е прочетен навреме · нищо не е взето',
      notPlayed: 'Не е прочетен · нищо не е взето',
    })
  })

  it('the release sub-line is this, character for character', () => {
    expect(stringsFor('en_US').songs.mine.greetingReleasedNotInTime(90)).toBe(
      'It was not read out within 90 minutes, so we released the money. It was only held, never taken.',
    )
    // Its second sentence is feminine on purpose: that one is about сумата, not about the поздрав.
    expect(stringsFor('bg_BG').songs.mine.greetingReleasedNotInTime(90)).toBe(
      'Не беше прочетен в рамките на 90 минути, затова освободихме сумата. Беше само запазена, не е взета.',
    )
  })
})
