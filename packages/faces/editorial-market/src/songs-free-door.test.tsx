// @vitest-environment jsdom
// The second door on the guest's decide screen (#992, D162): a venue with a price that has opened
// the free option lets a guest choose a free request. What is held here, in both languages:
//
//   - the door shut: the paid form as it always was, no choice, and an ask that carries nothing
//     extra;
//   - the door open: a fieldset with a legend and two native radios, **Pay preselected**, each hint
//     tied to its own radio;
//   - choosing Free: no amount, no card step, no hold rule and no address field anywhere on the
//     step, the free button, the tied greeting only where the venue gives that kind away, and an ask
//     that says it is free;
//   - Martin's rule (12-07): **a song with a live paid request offers no choice at all** and no line
//     about why, because saying somebody paid would tell a guest about another guest's money
//     (D162). A song with none still offers it.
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

/** Anything that reads as money: a currency, a decimal amount or a Bulgarian lev. */
const MONEY = /€|\$|EUR|BGN|лв|\d+[.,]\d\d/

/** The venue's request price (500 minor units) as the screen writes it. */
const FIVE = /5[.,]00/

/** A priced venue that has opened the free option and takes tied greetings with a price. */
const DOOR_OPEN: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
  tiedGreetings: true,
  freeStandingGreetings: false,
  freeTiedGreetings: false,
  freeStandaloneGreetings: false,
  freeRequests: true,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

const DOOR_SHUT: SongsState = { ...DOOR_OPEN, freeRequests: false }

const PICKED = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }

function bind(over: Partial<SongsBinding> = {}): SongsBinding {
  return {
    stage: 'ready',
    state: DOOR_OPEN,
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
    payForm: { mount: vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() })) },
    payment: null,
    ...over,
  }
}

function draw(locale: Locale, over: Partial<SongsBinding> = {}): SongsBinding {
  const songs = bind(over)
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={songs} />)
  return songs
}

const radios = (): HTMLInputElement[] => screen.getAllByRole('radio') as HTMLInputElement[]
const send = (): HTMLElement => screen.getAllByRole('button').at(-1) as HTMLElement

describe.each(LANGUAGES)('the free door on the decide screen, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('shows no choice while the venue has not opened the door, and the ask carries nothing extra', () => {
    const songs = draw(locale, { state: DOOR_SHUT })
    expect(screen.queryByRole('group', { name: words.decide.kindLegend })).toBeNull()
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(document.querySelector('.sg-price')?.textContent).toMatch(FIVE)
    fireEvent.click(send())
    expect(songs.ask).toHaveBeenCalledWith()
  })

  it('offers a legend and two native radios with Pay preselected, each hint tied to its radio', () => {
    draw(locale)
    const group = screen.getByRole('group', { name: words.decide.kindLegend })
    expect(group.tagName).toBe('FIELDSET')
    const [pay, free] = radios()
    expect(pay?.type).toBe('radio')
    expect(pay?.checked).toBe(true)
    expect(free?.checked).toBe(false)
    expect(pay?.name).toBe(free?.name)
    const payLabel = pay?.labels?.[0]?.textContent ?? ''
    expect(payLabel.startsWith(words.decide.kindPaid(''))).toBe(true)
    expect(payLabel).toMatch(FIVE)
    expect(free?.labels?.[0]?.textContent).toBe(words.decide.kindFree)
    expect(pay?.getAttribute('aria-describedby')).not.toBe(free?.getAttribute('aria-describedby'))
    for (const [radio, hint] of [
      [pay, words.decide.kindPaidHint],
      [free, words.decide.kindFreeHint],
    ] as const) {
      const id = radio?.getAttribute('aria-describedby') ?? ''
      expect(document.getElementById(id)?.textContent).toBe(hint)
    }
    // The venue's own line "Request: 5.00" is replaced by the choice, not repeated beside it.
    expect(document.querySelector('.sg-price')).toBeNull()
  })

  it('keeps the paid form whole while Pay is chosen: the address, the hold rule, the amount', () => {
    const songs = draw(locale)
    expect(screen.getByLabelText(words.decide.emailLabel)).toBeTruthy()
    expect(screen.getByTestId('hold-rule')).toBeTruthy()
    expect(send().textContent?.startsWith(words.decide.send(''))).toBe(true)
    expect(send().textContent).toMatch(FIVE)
    fireEvent.click(send())
    expect(songs.ask).toHaveBeenCalledWith()
  })

  it('on Free drops the amount, the card step, the hold rule and the address, and sends it free', () => {
    const songs = draw(locale)
    const payLabel = radios()[0]?.labels?.[0]?.textContent ?? ''
    fireEvent.click(radios()[1] as HTMLElement)
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(radios()[1]?.checked).toBe(true)
    expect(screen.queryByTestId('hold-rule')).toBeNull()
    expect(screen.queryByTestId('song-card-form')).toBeNull()
    expect(screen.queryByLabelText(words.decide.emailLabel)).toBeNull()
    expect(panel.textContent ?? '').not.toContain(words.decide.emailHint)
    expect(panel.textContent).toContain(words.decide.sameSongFree)
    expect(panel.textContent).not.toContain(words.decide.sameSong)
    // The one amount left on the step is the Pay radio's own label, which names that choice.
    expect((panel.textContent ?? '').replace(payLabel, '')).not.toMatch(MONEY)
    expect(send().textContent).toBe(words.decide.sendFree)
    fireEvent.click(send())
    expect(songs.ask).toHaveBeenCalledWith({ free: true })
  })

  it('goes back to the paid form when Pay is chosen again', () => {
    const songs = draw(locale)
    fireEvent.click(radios()[1] as HTMLElement)
    fireEvent.click(radios()[0] as HTMLElement)
    expect(screen.getByLabelText(words.decide.emailLabel)).toBeTruthy()
    fireEvent.click(send())
    expect(songs.ask).toHaveBeenCalledWith()
  })

  // A greeting is the venue's to give away, kind by kind (D196): on a free request it is offered
  // only where `sg_tied_free` is on, and then it names no amount.
  it('offers a greeting on a free request where the venue gives the tied kind away, at no amount', () => {
    draw(locale, { state: { ...DOOR_OPEN, freeTiedGreetings: true } })
    fireEvent.click(radios()[1] as HTMLElement)
    expect(screen.getByLabelText(words.decide.greetingLabel)).toBeTruthy()
    const panel = screen.getByRole('region', { name: words.decide.title })
    expect(panel.textContent).toContain(words.decide.greetingHintFree)
    expect(panel.textContent).not.toContain(words.decide.greetingHint('3.00'))
  })

  it('drops the greeting field, and what was typed in it, when the venue does not give it away', () => {
    const songs = draw(locale, { greeting: 'Happy birthday' })
    expect(screen.getByLabelText(words.decide.greetingLabel)).toBeTruthy()
    fireEvent.click(radios()[1] as HTMLElement)
    expect(screen.queryByLabelText(words.decide.greetingLabel)).toBeNull()
    expect(songs.setGreeting).toHaveBeenCalledWith('')
  })

  // Martin's rule, both sides (12-07). The absence of the choice is the whole design, so there is
  // no line at all that says why.
  it('offers no choice on a song that has a live paid request, and no line about it', () => {
    const live = draw(locale, { state: { ...DOOR_OPEN, livePaid: ['abc'] } })
    expect(screen.queryByRole('group', { name: words.decide.kindLegend })).toBeNull()
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    const panel = screen.getByRole('region', { name: words.decide.title })
    // Today's paid form, unchanged: the price line, the same-song line, the address, the hold rule.
    expect(panel.querySelector('.sg-price')?.textContent).toMatch(FIVE)
    expect(panel.textContent).toContain(words.decide.sameSong)
    expect(screen.getByLabelText(words.decide.emailLabel)).toBeTruthy()
    expect(screen.getByTestId('hold-rule')).toBeTruthy()
    // Nothing on the screen says why: no refusal and no line about another guest's payment.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(panel.textContent).not.toContain(words.decide.kindFree)
    fireEvent.click(send())
    expect(live.ask).toHaveBeenCalledWith()
  })

  // A refused free ask says to ask at the price, which is only true if the screen then reads the
  // state again and shows the paid form: the host does, and what it hands back is drawn here.
  it('says the free ask was refused, and shows the paid form once the state is read again', () => {
    const songs = bind({ refusal: 'free_not_allowed' })
    const view = { ...richView(), locale }
    const { rerender } = render(<EditorialMarketSongs view={view} songs={songs} />)
    expect(screen.getByRole('alert').textContent).toBe(words.refusal.free_not_allowed)
    rerender(
      <EditorialMarketSongs
        view={view}
        songs={{ ...songs, state: { ...DOOR_OPEN, livePaid: ['abc'] } }}
      />,
    )
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(screen.getByRole('alert').textContent).toBe(words.refusal.free_not_allowed)
    expect(send().textContent).toMatch(FIVE)
  })

  it('still offers the choice on another song while one has a live paid request', () => {
    draw(locale, { state: { ...DOOR_OPEN, livePaid: ['somebody-elses-song'] } })
    expect(radios()).toHaveLength(2)
  })
})
