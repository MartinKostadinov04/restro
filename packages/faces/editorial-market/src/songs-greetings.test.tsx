// @vitest-environment jsdom
// The song screen's greetings (#527; D169): the panel for a greeting on its own, the request row for
// one, and the three refusal lines, one per stage. What is proved:
//   - the panel shows only where the venue takes greetings on their own at a price, and sends them;
//   - a greeting's row has its own heading and never a song's place or "played";
//   - a refused greeting says what is true at its stage, in both languages, with "taken" and never
//     "charged", and the played line names no next step on purpose;
//   - the button to change and send again exists only where the panel does and the words are still
//     on this phone, so the screen never promises a step it cannot do.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  status: 'waiting',
  place: 3,
  greeting: null,
  greetingResent: false,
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

function draw(locale: Locale, over: Partial<SongsBinding> = {}, state: SongsState = STATE) {
  return render(
    <EditorialMarketSongs view={{ ...richView(), locale }} songs={binding({ state, ...over })} />,
  )
}

const line = () => screen.getByTestId('greeting-line').textContent

describe.each(LANGUAGES)('the greeting panel in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('is there where the venue takes greetings on their own at a price, and sends one', () => {
    const askGreeting = vi.fn()
    draw(locale, { standaloneGreeting: 'Happy birthday Ana', askGreeting })
    expect(screen.getByRole('region', { name: words.greetingOnly.title })).toBeTruthy()
    const button = screen.getByRole('button', { name: /4/ })
    fireEvent.click(button)
    expect(askGreeting).toHaveBeenCalledOnce()
  })

  it('names its own price in the hint and the button, not the song’s', () => {
    draw(locale, { standaloneGreeting: 'Hi' })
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
      { ...STATE, freeStandingGreetings: false },
      {
        ...STATE,
        price: {
          requestMinor: 500,
          tiedGreetingMinor: 300,
          freeGreetingMinor: null,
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
    draw(locale, {}, { ...STATE, mine: [alone({ greeting: 'waiting' })] })
    const row = screen.getByTestId('song-request')
    expect(row.textContent).toContain(mine.greetingTitle)
    expect(screen.queryByTestId('song-place')).toBeNull()
    expect(line()).toBe(mine.greetingWaiting)
  })

  it('says how many are ahead, as a count and never a time', () => {
    draw(locale, {}, { ...STATE, mine: [alone({ greeting: 'approved', ahead: 2 })] })
    expect(line()).toBe(mine.greetingAhead(2))
    cleanup()
    draw(locale, {}, { ...STATE, mine: [alone({ greeting: 'approved', ahead: 0 })] })
    expect(line()).toBe(mine.greetingNext)
  })

  it('says it was read out once the DJ has read it, and not "played"', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          alone({
            greeting: 'approved',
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

describe.each(LANGUAGES)('the three refusals in %s', (_name, locale) => {
  const mine = stringsFor(locale).songs.mine
  const ended = {
    status: 'refused',
    moneyState: 'released',
    reason: 'greeting_refused',
    canWithdraw: false,
  }

  it('tied, song still waiting, the one re-send unused: names the step and gives it a button', () => {
    draw(locale, {}, { ...STATE, mine: [request({ greeting: 'refused' })] })
    expect(line()).toBe(mine.greetingRefusedQueuedRetry)
    expect(screen.getByTestId('greeting-resend').textContent).toBe(mine.greetingResend)
  })

  it('tied, the re-send is spent: the line that names no step, and no button (D185 3.4)', () => {
    // Still in the queue, still refused, but the second refusal is final: the plain line.
    draw(locale, {}, { ...STATE, mine: [request({ greeting: 'refused', greetingResent: true })] })
    expect(line()).toBe(mine.greetingRefusedQueued)
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
  })

  it('tied, opening the re-send form moves the focus into its field', () => {
    // Pinned on purpose: the click removes the button from the document, so without this the focus
    // falls to the page body and a keyboard or screen-reader user is left nowhere.
    draw(locale, {}, { ...STATE, mine: [request({ greeting: 'refused' })] })
    fireEvent.click(screen.getByTestId('greeting-resend'))
    expect(document.activeElement).toBe(screen.getByTestId('greeting-resend-field'))
  })

  it('tied, a free request in the queue: the retry line and the button, and no price on the form', () => {
    // A free request has no place by design, yet it is in the queue and has its one re-send.
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({
            greeting: 'refused',
            isFree: true,
            moneyState: null,
            amountMinor: 0,
            place: null,
          }),
        ],
      },
    )
    expect(line()).toBe(mine.greetingRefusedQueuedRetry)
    fireEvent.click(screen.getByTestId('greeting-resend'))
    const form = screen.getByTestId('greeting-resend-form')
    expect(form.textContent).not.toMatch(/\d[.,]\d{2}|€|EUR|лв/)
    expect(screen.getByTestId('greeting-resend-send').textContent).toBe(mine.resendSend)
  })

  it('tied, re-sent and waiting: says the new wording and the song wait for the DJ', () => {
    draw(locale, {}, { ...STATE, mine: [request({ greeting: 'waiting', greetingResent: true })] })
    expect(line()).toBe(mine.greetingResentWaiting)
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
  })

  it('tied, the re-send form opens on the row with the refused words, not the free-standing box', () => {
    const resendTiedGreeting = vi.fn()
    draw(
      locale,
      { resendTiedGreeting, sentGreetingWords: () => 'Happy birthday Ana' },
      { ...STATE, mine: [request({ greeting: 'refused' })] },
    )
    fireEvent.click(screen.getByTestId('greeting-resend'))
    const field = screen.getByTestId('greeting-resend-field') as HTMLTextAreaElement
    expect(field.value).toBe('Happy birthday Ana')
    expect(field.closest('[data-testid="song-request"]')).not.toBeNull()
    // The free-standing box is a different field, and it was not filled.
    const box = screen.getByLabelText(stringsFor(locale).songs.greetingOnly.label, {
      selector: '[data-song-greeting]',
    }) as HTMLTextAreaElement
    expect(box).not.toBe(field)
    expect(box.value).toBe('')
    // The consequence is said before he commits, and the send is for these words on this request.
    expect(screen.getByTestId('greeting-resend-form').textContent).toContain(mine.resendHint)
    fireEvent.change(field, { target: { value: 'Happy birthday, Ana!' } })
    fireEvent.click(screen.getByTestId('greeting-resend-send'))
    expect(resendTiedGreeting).toHaveBeenCalledWith(request().id, 'Happy birthday, Ana!')
  })

  it('tied, the re-send form shows no price anywhere', () => {
    draw(locale, {}, { ...STATE, mine: [request({ greeting: 'refused' })] })
    fireEvent.click(screen.getByTestId('greeting-resend'))
    const form = screen.getByTestId('greeting-resend-form')
    expect(form.textContent).not.toMatch(/\d[.,]\d{2}|€|EUR|лв/)
    expect(screen.getByTestId('greeting-resend-send').textContent).toBe(mine.resendSend)
  })

  it('on its own, with a song open in the request panel: no button, the panel is not drawn', () => {
    draw(
      locale,
      {
        picked: { providerRef: 'abc', title: 'S', artist: 'A' },
      },
      { ...STATE, mine: [alone({ greeting: 'refused', ...ended })] },
    )
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
    expect(line()).toBe(mine.greetingRefusedAlone)
  })

  it('tied, song played: nothing was taken for the greeting, and no next step or button', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({
            greeting: 'refused',
            status: 'played',
            moneyState: 'captured',
            canWithdraw: false,
          }),
        ],
      },
    )
    expect(line()).toBe(mine.greetingRefusedPlayed)
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
  })

  it('on its own, words still on the phone: names the step and gives it a real button', () => {
    const resendGreeting = vi.fn()
    draw(locale, { resendGreeting }, { ...STATE, mine: [alone({ greeting: 'refused', ...ended })] })
    expect(line()).toBe(mine.greetingRefusedAloneRetry)
    fireEvent.click(screen.getByRole('button', { name: mine.greetingResend }))
    expect(resendGreeting).toHaveBeenCalledWith(request().id)
  })

  it('on its own, after a reload (no words kept): the button is there and focuses the empty field', async () => {
    // The host has nothing to put back (`resendGreeting` leaves the field empty), yet the step is
    // real wherever the panel is: he types the greeting again and the normal send follows.
    const resendGreeting = vi.fn()
    draw(locale, { resendGreeting }, { ...STATE, mine: [alone({ greeting: 'refused', ...ended })] })
    expect(line()).toBe(mine.greetingRefusedAloneRetry)
    fireEvent.click(screen.getByRole('button', { name: mine.greetingResend }))
    const field = screen.getByLabelText(stringsFor(locale).songs.greetingOnly.label)
    expect((field as HTMLTextAreaElement).value).toBe('')
    await waitFor(() => expect(document.activeElement).toBe(field))
  })

  it('tied, song with the DJ now: nothing taken, the song still with him, no promise to play', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        mine: [
          request({ greeting: 'refused', status: 'with_dj', place: null, canWithdraw: false }),
        ],
      },
    )
    expect(line()).toBe(mine.greetingRefusedWithDj)
    expect(mine.greetingRefusedWithDj).not.toMatch(/will (still )?play|ще бъде пусната/i)
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
  })

  it('on its own, venue no longer takes greetings: never a step the screen cannot do', () => {
    draw(
      locale,
      {},
      {
        ...STATE,
        freeStandingGreetings: false,
        freeTiedGreetings: false,
        freeStandaloneGreetings: false,
        freeRequests: false,
        livePaid: [],
        mine: [alone({ greeting: 'refused', ...ended })],
      },
    )
    expect(line()).toBe(mine.greetingRefusedAlone)
    expect(screen.queryByTestId('greeting-resend')).toBeNull()
  })

  it('says "taken", never "charged", and never "round", on every line', () => {
    const sw = stringsFor(locale).songs
    const all = [
      ...Object.values(sw.mine).filter((one): one is string => typeof one === 'string'),
      sw.mine.greetingAhead(2),
      sw.greetingOnly.title,
      sw.greetingOnly.label,
      sw.greetingOnly.hint('4,00'),
      sw.greetingOnly.send('4,00'),
    ].join(' ')
    expect(all).not.toMatch(/charged|collected|settled|round|кръг|удържан|блокиран/i)
    const taken = locale === 'en_US' ? /taken/ : /взето/
    for (const one of [
      mine.greetingRefusedPlayed,
      mine.greetingRefusedAlone,
      mine.greetingRefusedAloneRetry,
    ]) {
      expect(one).toMatch(taken)
    }
  })

  it('says a waiting greeting is to be checked, not read: it is not read yet (D169)', () => {
    expect(stringsFor('en_US').songs.mine.greetingWaiting).toBe(
      'Your greeting is waiting for the DJ to check it.',
    )
    expect(stringsFor('bg_BG').songs.mine.greetingWaiting).toBe(
      'Поздравът ви чака диджеят да го прегледа.',
    )
  })

  it('keeps the played line’s lack of a next step on purpose', () => {
    expect(mine.greetingRefusedPlayed).not.toMatch(/send it again|изпратите отново/i)
    expect(mine.greetingRefusedQueued).not.toMatch(/send it again|изпратите отново/i)
    expect(mine.greetingRefusedAloneRetry).toMatch(/send it again|изпратите отново/i)
  })
})
