// @vitest-environment jsdom
// The optional email field on the pay step (#883; D189 points 1 and 6a), drawn with the shell's
// real words in both languages.
//
// What it proves, which is what Menu design specified:
//
//   - the field mirrors the optional name field: a label, a muted hint, the hint joined on
//     `aria-describedby`, and the input typed as an email (`type`, `inputMode`, `autoComplete`);
//   - it shows whatever the venue does about names, because the DJ never sees this one;
//   - **nothing is checked while he types**: the error appears when he leaves the field or sends,
//     never per keystroke, and joins the hint's description only while it shows — and a correction
//     clears it at once, rather than being re-announced on every key;
//   - a send with something that is not an address does not ask, says so, and moves the focus to
//     the field, which on a narrow phone is what brings the error into view — and emptying the
//     field is the way on, since it is optional, so an empty one asks as before;
//   - it is the last field of the step, with only the standing hints between it and the button.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

const STATE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
  tiedGreetings: false,
  freeStandingGreetings: false,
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

const PICKED = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }

const binding = (over: Partial<SongsBinding> = {}, state: SongsState = STATE): SongsBinding => ({
  stage: 'ready',
  state,
  retry: vi.fn(),
  query: '',
  setQuery: vi.fn(),
  searchStatus: 'idle',
  hits: [],
  narrowed: false,
  searchWider: vi.fn(),
  picked: PICKED,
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
  const songs = binding(over, state)
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={songs} />)
  return songs
}

/** The send button is the last button of the decision. */
const sendButton = () => screen.getAllByRole('button').at(-1) as HTMLElement

describe.each(LANGUAGES)('the optional email on the pay step, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs.decide

  const field = () => screen.getByLabelText(words.emailLabel) as HTMLInputElement

  it('draws a labelled email field with its hint, typed as an email', () => {
    draw(locale)
    const input = field()
    expect(input.getAttribute('type')).toBe('email')
    expect(input.getAttribute('inputmode')).toBe('email')
    expect(input.getAttribute('autocomplete')).toBe('email')
    expect(input.getAttribute('maxlength')).toBe('254')
    const described = input.getAttribute('aria-describedby') ?? ''
    expect(described).not.toBe('')
    // The hint is what the field describes itself with, and nothing else while nothing is wrong.
    const hint = document.getElementById(described.split(' ')[0] ?? '')
    expect(hint?.textContent).toBe(words.emailHint)
    expect(described.split(' ')).toHaveLength(1)
  })

  it('shows whatever the venue does about names: the DJ never sees this one', () => {
    draw(locale, {}, { ...STATE, showNames: false })
    expect(screen.queryByLabelText(words.nameLabel)).toBeNull()
    expect(field()).toBeTruthy()
  })

  it('says nothing while he types, and only once he leaves the field', () => {
    const songs = draw(locale, { email: 'guest@' })
    // Typing: the binding is told, and nothing is said about it yet.
    fireEvent.change(field(), { target: { value: 'guest@e' } })
    expect(songs.setEmail).toHaveBeenCalledWith('guest@e')
    expect(screen.queryByText(words.emailInvalid)).toBeNull()
    fireEvent.blur(field())
    expect(screen.getByText(words.emailInvalid)).toBeTruthy()
    // And only then does the error join the hint's description.
    const described = (field().getAttribute('aria-describedby') ?? '').split(' ')
    expect(described).toHaveLength(2)
    const error = document.getElementById(described[1] ?? '')
    expect(error?.textContent).toBe(words.emailInvalid)
    expect(field().getAttribute('aria-invalid')).toBe('true')
  })

  it('clears the error as soon as he starts correcting it', () => {
    draw(locale, { email: 'nonsense' })
    fireEvent.blur(field())
    expect(screen.getByText(words.emailInvalid)).toBeTruthy()
    // One key of a correction puts the field back to unchecked, so a reader is not told the same
    // thing again on every key; the next blur is what looks at it afresh.
    fireEvent.change(field(), { target: { value: 'nonsens' } })
    expect(screen.queryByText(words.emailInvalid)).toBeNull()
    expect(field().getAttribute('aria-invalid')).toBeNull()
    expect((field().getAttribute('aria-describedby') ?? '').split(' ')).toHaveLength(1)
    fireEvent.blur(field())
    expect(screen.getByText(words.emailInvalid)).toBeTruthy()
  })

  it('says nothing about an address that is one, however he leaves the field', () => {
    draw(locale, { email: 'guest@example.com' })
    fireEvent.blur(field())
    expect(screen.queryByText(words.emailInvalid)).toBeNull()
    expect(field().getAttribute('aria-invalid')).toBeNull()
  })

  it('does not ask when the address is wrong, and says so at the send', () => {
    const songs = draw(locale, { email: 'nonsense' })
    expect(screen.queryByText(words.emailInvalid)).toBeNull()
    fireEvent.click(sendButton())
    expect(songs.ask).not.toHaveBeenCalled()
    expect(screen.getByText(words.emailInvalid)).toBeTruthy()
  })

  it('moves the focus to the field when it holds the send', () => {
    draw(locale, { email: 'nonsense' })
    fireEvent.click(sendButton())
    expect(document.activeElement).toBe(field())
  })

  it('is the last field of the step, with only the standing hints after it', () => {
    draw(locale, {}, { ...STATE, tiedGreetings: true })
    const greeting = screen.getByLabelText(words.greetingLabel)
    const order = [...document.querySelectorAll('input, textarea, button')]
    expect(order.indexOf(field())).toBeGreaterThan(order.indexOf(greeting))
    expect(order.indexOf(field())).toBeLessThan(order.indexOf(sendButton()))
  })

  it('falls straight after the name where the venue takes no greetings', () => {
    draw(locale)
    const order = [...document.querySelectorAll('input, textarea')]
    expect(order.indexOf(field())).toBe(order.indexOf(screen.getByLabelText(words.nameLabel)) + 1)
  })

  it('asks as before with the field empty, and with an address in it', () => {
    const empty = draw(locale, { email: '' })
    fireEvent.click(sendButton())
    expect(empty.ask).toHaveBeenCalledTimes(1)
    cleanup()
    const given = draw(locale, { email: 'guest@example.com' })
    fireEvent.click(sendButton())
    expect(given.ask).toHaveBeenCalledTimes(1)
  })

  it('never says receipt, in either language, anywhere on the step', () => {
    draw(locale)
    const read = document.body.textContent ?? ''
    for (const forbidden of ['receipt', 'разписка', 'касова бележка']) {
      expect(read.toLowerCase(), forbidden).not.toContain(forbidden)
    }
  })
})
