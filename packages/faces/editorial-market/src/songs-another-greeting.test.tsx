// @vitest-environment jsdom
// The row's "another" button (#769; D105, copy rule 12, SR-4). A greeting sent on its own, once read
// out, is offered a button for ANOTHER GREETING, which takes him to the greeting field and scrolls it
// into view, or no button at all when that field is not on the screen. A song row, and a greeting
// tied to a song, keep "Ask for another song" and the search. Every case checks three things, not
// one: the label, the element the focus lands on, and the absence of the button where no panel is
// drawn (a test scoped to one element proves only that element).
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale, string, string])[] = [
  ['English', 'en_US', 'Send another greeting', 'Ask for another song'],
  ['Bulgarian', 'bg_BG', 'Изпрати друг поздрав', 'Заяви друга песен'],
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
const song = (over: Partial<Mine> = {}): Mine => ({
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
  song({
    kind: 'greeting',
    title: null,
    artist: null,
    greeting: 'approved',
    amountMinor: 400,
    ...over,
  })

/** The two stages that offer the button, each as a paid row of the kind. */
const STAGES: readonly (readonly [string, Partial<Mine>])[] = [
  ['played', {}],
  ['ended', { status: 'released', moneyState: 'released', reason: 'not_played_in_time' }],
]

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

function draw(
  locale: Locale,
  row: Mine,
  state: Partial<SongsState>,
  over: Partial<SongsBinding> = {},
) {
  return render(
    <EditorialMarketSongs
      view={{ ...richView(), locale }}
      songs={binding({ state: { ...STATE, ...state, mine: [row] }, ...over })}
    />,
  )
}

/** The row's own quiet buttons whose text is one of the two "another" labels. */
function anotherButtons(greeting: string, songLabel: string): string[] {
  return screen
    .queryAllByRole('button')
    .map((button) => button.textContent ?? '')
    .filter((text) => text === greeting || text === songLabel)
}

const scrolled = vi.fn()
beforeEach(() => {
  scrolled.mockReset()
  Element.prototype.scrollIntoView = scrolled
})

describe('the strings, character for character', () => {
  it('has the greeting button in both languages and leaves the song button alone', () => {
    expect(stringsFor('en_US').songs.mine.anotherGreeting).toBe('Send another greeting')
    expect(stringsFor('bg_BG').songs.mine.anotherGreeting).toBe('Изпрати друг поздрав')
    expect(stringsFor('en_US').songs.mine.another).toBe('Ask for another song')
    expect(stringsFor('bg_BG').songs.mine.another).toBe('Заяви друга песен')
  })
})

describe.each(LANGUAGES)('in %s', (_name, locale, greetingLabel, songLabel) => {
  describe.each(STAGES)('a %s row', (_stage, stage) => {
    it('on its own, with the panel drawn: the greeting button, the field focused and scrolled to', () => {
      draw(locale, alone(stage), {})
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([greetingLabel])
      fireEvent.click(screen.getByRole('button', { name: greetingLabel }))
      const field = document.querySelector('[data-song-greeting]')
      expect(field).not.toBeNull()
      expect(document.activeElement).toBe(field)
      expect(document.activeElement?.getAttribute('data-song-search')).toBeNull()
      expect(scrolled).toHaveBeenCalledWith({ block: 'center' })
    })

    it('on its own, with the greeting panel turned off for the venue: no button at all', () => {
      draw(locale, alone(stage), { freeStandingGreetings: false })
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
      expect(document.querySelector('[data-song-greeting]')).toBeNull()
    })

    it('on its own, with the venue taking no free-standing price: no button at all', () => {
      draw(locale, alone(stage), { price: { ...STATE.price!, freeGreetingMinor: null } })
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
    })

    it('on its own, with a song open on the screen: no button at all', () => {
      draw(locale, alone(stage), {}, { picked: { providerRef: 'abc', title: 'B', artist: 'C' } })
      expect(document.querySelector('[data-song-greeting]')).toBeNull()
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
    })

    it('on its own, with the door shut: no button at all', () => {
      draw(locale, alone(stage), { door: 'closed' })
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
    })

    it('a song row: the song button and the search, whether or not greetings are on', () => {
      for (const freeStandingGreetings of [true, false]) {
        const { unmount } = draw(locale, song(stage), { freeStandingGreetings })
        expect(anotherButtons(greetingLabel, songLabel)).toEqual([songLabel])
        fireEvent.click(screen.getByRole('button', { name: songLabel }))
        expect(document.activeElement?.getAttribute('data-song-search')).not.toBeNull()
        expect(document.activeElement?.getAttribute('data-song-greeting')).toBeNull()
        unmount()
      }
    })

    it('a song row with a greeting tied to it: the song button and the search, never the greeting one', () => {
      for (const freeStandingGreetings of [true, false]) {
        const { unmount } = draw(locale, song({ ...stage, greeting: 'approved' }), {
          freeStandingGreetings,
        })
        expect(anotherButtons(greetingLabel, songLabel)).toEqual([songLabel])
        fireEvent.click(screen.getByRole('button', { name: songLabel }))
        expect(document.activeElement?.getAttribute('data-song-search')).not.toBeNull()
        unmount()
      }
    })

    it('a song row offers no button once songs cannot be asked for', () => {
      draw(locale, song(stage), { door: 'closed' })
      expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
    })
  })

  it('a greeting on its own that is still waiting offers neither button', () => {
    draw(locale, alone({ status: 'waiting', moneyState: 'held' }), {})
    expect(anotherButtons(greetingLabel, songLabel)).toEqual([])
  })

  describe('an ended greeting on its own, panel drawn', () => {
    const resend = stringsFor(locale).songs.mine.greetingResend
    const refused = alone({ status: 'refused', moneyState: 'released', greeting: 'refused' })

    it('refused: the re-send is there and the generic button gives way (D169)', () => {
      draw(locale, refused, {})
      // Two facts, not a count: a count would fail for the wrong reason once the row gains a control.
      expect(screen.queryByRole('button', { name: resend })).not.toBeNull()
      expect(screen.queryByRole('button', { name: greetingLabel })).toBeNull()
      expect(screen.queryByRole('button', { name: songLabel })).toBeNull()
    })

    it('refused: the re-send and the generic button are never drawn together', () => {
      // Guards only that pair being one; the facts above are the real assertions.
      draw(locale, refused, {})
      const both = screen
        .getAllByRole('button')
        .filter((button) => [resend, greetingLabel].includes(button.textContent ?? ''))
      expect(both).toHaveLength(1)
    })

    it.each([
      ['swept, greeting waiting', { status: 'swept', greeting: 'waiting' }],
      [
        'withdrawn, greeting approved',
        { status: 'withdrawn', greeting: 'approved', withdrawn: true },
      ],
      ['released, greeting approved', { status: 'released', greeting: 'approved' }],
    ] as const)('not refused (%s): still offers another greeting', (_what, over) => {
      draw(locale, alone({ moneyState: 'released', ...over }), {})
      expect(screen.queryByRole('button', { name: greetingLabel })).not.toBeNull()
      expect(screen.queryByRole('button', { name: resend })).toBeNull()
    })
  })
})
