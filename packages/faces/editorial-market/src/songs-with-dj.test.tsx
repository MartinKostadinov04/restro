// @vitest-environment jsdom
// The guest's screen for a song the DJ already has (#1025, D200). What is held here, in both
// languages:
//
//   - before the tap nothing changes: the ordinary decide step, with its price line and its send;
//   - after it, the line that says the song is already with the DJ, in a live region with the
//     focus on it, and none of the waiting step left — no price line, no kind choice, no same-song
//     line, no send for the request;
//   - the offer's send is `buyGreeting` and never the ask, which refuses a session that already
//     holds a backing row (#1062's first merge gate), and the optional address rides with it where
//     the greeting is sold and nowhere else;
//   - the greeting offered in the song's place: priced where the venue prices tied greetings, free
//     where it gives them away and has set no price, and absent where it takes none;
//   - **the gate reads the venue's two switches and never the song's money**: a venue that gives
//     tied greetings away and prices none still offers one, and a song in `livePaid` changes
//     nothing on this path;
//   - words typed before the tap are in the offer's field, and they travel on the offer's own send.
import {
  type Locale,
  type SongsBinding,
  type SongsState,
  songAmountText,
  stringsFor,
} from '@restro/shell'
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

const PICKED = { providerRef: 'abc', title: 'Song A', artist: 'Artist A' }

/** A venue with a price that takes tied greetings at a price of their own. */
const PRICED: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
  tiedGreetings: true,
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

/**
 * The venue the gate was broken for: it takes tied greetings and **gives them away**, having set no
 * price for one. Deriving the offer from the song's money left this venue with the message and
 * nothing to buy.
 */
const GIVES_AWAY: SongsState = {
  ...PRICED,
  price: { ...PRICED.price, tiedGreetingMinor: null } as SongsState['price'],
  freeTiedGreetings: true,
}

/** A venue that takes no tied greeting at all: the message stands alone. */
const NO_GREETING: SongsState = { ...PRICED, tiedGreetings: false }

function bind(over: Partial<SongsBinding> = {}): SongsBinding {
  return {
    stage: 'ready',
    state: PRICED,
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
    withDj: PICKED.providerRef,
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

const note = (): HTMLElement | null => screen.queryByTestId('with-dj')
const offerSend = (): HTMLElement | null => screen.queryByTestId('with-dj-send')
const holdRule = (): HTMLElement | null => screen.queryByTestId('hold-rule')

describe.each(LANGUAGES)('a song the DJ already has, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('leaves the ordinary step alone until the tap says the DJ has the song', () => {
    draw(locale, { withDj: null })
    expect(note()).toBeNull()
    expect(document.querySelector('.sg-price')?.textContent).toMatch(MONEY)
    expect(screen.getAllByRole('button').at(-1)?.textContent).toMatch(MONEY)
  })

  it('says the song is with the DJ, in a live region with the focus, and drops the rest of the step', () => {
    draw(locale)
    const line = note() as HTMLElement
    expect(line.textContent).toBe(words.decide.withDj)
    expect(line.getAttribute('role')).toBe('status')
    expect(line.tabIndex).toBe(-1)
    expect(document.activeElement).toBe(line)
    // Nothing of the waiting step is true of this song any more.
    expect(document.querySelector('.sg-price')).toBeNull()
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(screen.queryByText(words.decide.sameSong)).toBeNull()
    expect(screen.queryByText(words.decide.sameSongFree)).toBeNull()
    // The way to another song stays, and no button declines the offer.
    expect(screen.getByText(words.decide.change)).toBeTruthy()
    const labels = screen.getAllByRole('button').map((button) => button.textContent)
    expect(labels).not.toContain(words.decide.send(songAmountText(500, 'EUR', locale)))
    expect(labels).not.toContain(words.decide.sendFree)
  })

  it('offers the greeting at the venue’s tied price, with the hold rule of this path', () => {
    const songs = draw(locale, { greeting: 'Happy birthday' })
    const priceText = songAmountText(300, 'EUR', locale)
    expect(screen.getByText(words.decide.withDjOffer)).toBeTruthy()
    const field = screen.getByLabelText(words.greetingOnly.label) as HTMLTextAreaElement
    // The words typed before the tap are in the offer's field, where the guest can see them.
    expect(field.value).toBe('Happy birthday')
    const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe(words.greetingOnly.hint(priceText))
    expect(holdRule()?.textContent).toBe(words.hold.ruleWithDj(90))
    const send = offerSend() as HTMLElement
    expect(send.textContent).toBe(words.greetingOnly.send(priceText))
    fireEvent.click(send)
    // **`buyGreeting`, and never the ask.** This guest's backing is already written by the tap
    // that offered this, and the ask refuses exactly that state, so a send through it would be
    // refused however the screen read (#1062's first merge gate, proved against the real command
    // in `packages/core/src/service/songs/with-dj-backing.test.ts`).
    expect(songs.buyGreeting).toHaveBeenCalledWith('Happy birthday')
    expect(songs.ask).not.toHaveBeenCalled()
  })

  // **The ask's own address field, where the greeting is sold** (D189 point 1, resolved on #1062 by
  // the menu design area): the same label and the same hint, which is what "no new strings" means
  // here — the values are read from the wording owner's file, so a copy of its own would fail this.
  it('offers the ask’s own address field for the greeting’s payment, as the step’s last field', () => {
    const songs = draw(locale, { greeting: 'Happy birthday' })
    const field = screen.getByLabelText(words.decide.emailLabel) as HTMLInputElement
    expect(field.tagName).toBe('INPUT')
    expect(field.required).toBe(false)
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      words.decide.emailHint,
    )
    fireEvent.change(field, { target: { value: 'mira@example.test' } })
    expect(songs.setEmail).toHaveBeenCalledWith('mira@example.test')

    // Its place is the ask's: the last field of the step, after the greeting and before the send,
    // with only the hold rule between it and the button.
    const greetingField = screen.getByLabelText(words.greetingOnly.label)
    const send = offerSend() as HTMLElement
    const after = (one: Node, two: Node) =>
      Boolean(one.compareDocumentPosition(two) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(after(greetingField, field)).toBe(true)
    expect(after(field, send)).toBe(true)
  })

  // A greeting the venue gives away takes no money, so there is no payment to confirm and no field
  // to ask for one. The server drops the address on that row in any case (D189 point 8a), which is
  // asserted where that decision lives; here it is the screen's half.
  it('asks for no address where the greeting is given away', () => {
    draw(locale, { state: GIVES_AWAY, greeting: 'Hello' })
    expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
    expect(screen.queryByLabelText(words.decide.emailLabel)).toBeNull()
    expect(screen.queryByText(words.decide.emailHint)).toBeNull()
  })

  // The ask's judgement too, at the same moment: an address that is not one holds the send and says
  // so in place, and the greeting is not lost to the provider's refusal of it (#915).
  it('holds the send on an address that is not one, and sends nothing', () => {
    const songs = draw(locale, { greeting: 'Happy birthday', email: 'mira@' })
    fireEvent.click(offerSend() as HTMLElement)
    expect(songs.buyGreeting).not.toHaveBeenCalled()
    const error = screen.getByText(words.decide.emailInvalid)
    expect(error.getAttribute('role')).toBe('alert')
    const field = screen.getByLabelText(words.decide.emailLabel) as HTMLInputElement
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(field)
    // And nothing about the address stops a guest who left none: it is never required.
    cleanup()
    const none = draw(locale, { greeting: 'Happy birthday' })
    fireEvent.click(offerSend() as HTMLElement)
    expect(none.buyGreeting).toHaveBeenCalledWith('Happy birthday')
  })

  it('sends nothing while the field is empty', () => {
    draw(locale)
    expect((offerSend() as HTMLButtonElement).disabled).toBe(true)
  })

  it('offers the greeting where the venue gives tied greetings away and prices none', () => {
    draw(locale, { state: GIVES_AWAY, greeting: 'Hello' })
    expect(screen.getByText(words.decide.withDjOffer)).toBeTruthy()
    const field = screen.getByLabelText(words.greetingOnly.label) as HTMLTextAreaElement
    const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe(words.greetingOnly.hintFree)
    expect(offerSend()?.textContent).toBe(words.greetingOnly.sendFree)
    // Nothing is held, so the hold rule has nothing to say.
    expect(holdRule()).toBeNull()
    expect(document.querySelector('.sg-panel')?.textContent).not.toMatch(MONEY)
  })

  it('reads the venue’s switches and not the song’s money: a song with a live paid request is the same', () => {
    for (const state of [PRICED, GIVES_AWAY]) {
      cleanup()
      draw(locale, {
        state: { ...state, freeRequests: true, livePaid: [PICKED.providerRef] },
        greeting: 'Hello',
      })
      expect(note()?.textContent).toBe(words.decide.withDj)
      expect(screen.getByText(words.decide.withDjOffer)).toBeTruthy()
      expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
    }
  })

  it('offers no greeting where the venue takes none: the line stands alone', () => {
    draw(locale, { state: NO_GREETING, greeting: 'Hello' })
    expect(note()?.textContent).toBe(words.decide.withDj)
    expect(screen.queryByText(words.decide.withDjOffer)).toBeNull()
    expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
    expect(holdRule()).toBeNull()
    expect(offerSend()).toBeNull()
  })
})

// ─── The guest's own row, once the greeting is bought ──────────────────────────────────────────

const ID = 'sq_0123456789abcdefABCDEF'
type Mine = SongsState['mine'][number]

/**
 * Their own row for a greeting bought on a song the DJ already has: the song was asked for free by
 * somebody else, nothing was taken for it, and the money on this row is the greeting's — so the
 * row is not a free one (D199, D200).
 */
const row = (over: Partial<Mine> = {}): Mine => ({
  id: ID as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: true,
  ownFree: false,
  status: 'with_dj',
  place: null,
  greeting: null,
  greetingResent: false,
  ahead: null,
  moneyState: 'awaiting_guest',
  moneyWasHeld: false,
  reason: null,
  amountMinor: 300,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  report: null,
  canReport: false,
  ...over,
})

const mine = (over: Partial<SongsBinding> = {}, request: Mine = row()): SongsBinding =>
  bind({
    state: { ...PRICED, mine: [request] },
    picked: null,
    joined: ID,
    payment: {
      requestId: ID,
      reply: {
        state: 'form',
        reason: null,
        form: { provider: 'sim', values: { a: 'b' }, endsAt: '2026-12-11T22:30:00+02:00' },
      },
    },
    ...over,
  })

describe.each(LANGUAGES)('the guest’s own row on this path, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('pays for the greeting, holds it by this path’s rule, and names no price for the song', () => {
    render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={mine()} />)
    expect(screen.getByText(words.card.textGreeting)).toBeTruthy()
    expect(screen.queryByText(words.card.text)).toBeNull()
    expect(holdRule()?.textContent).toBe(words.hold.ruleWithDj(90))
    // The note never names a price on this path, the card step included (D200).
    expect(screen.getByText(words.mine.joinedFree)).toBeTruthy()
    expect(screen.queryByText(words.mine.joined)).toBeNull()
  })

  it('keeps the song’s own words for a card step this screen did not open on the DJ’s set', () => {
    render(
      <EditorialMarketSongs
        view={{ ...richView(), locale }}
        songs={mine({ joined: null, withDj: null })}
      />,
    )
    expect(screen.getByText(words.card.text)).toBeTruthy()
    expect(screen.queryByText(words.card.textGreeting)).toBeNull()
    expect(holdRule()?.textContent).toBe(words.hold.rule(90))
  })

  it('holds the greeting by this path’s rule while the money stands, and says the DJ has the song', () => {
    render(
      <EditorialMarketSongs
        view={{ ...richView(), locale }}
        songs={mine({ payment: null }, row({ moneyState: 'held', moneyWasHeld: true }))}
      />,
    )
    expect(screen.getByText(words.mine.withDj)).toBeTruthy()
    expect(holdRule()?.textContent).toBe(words.hold.ruleWithDj(90))
    // Which stages carry a note at all is #784's rule, which this path does not change: with the
    // hold standing, the row's own lines are the only thing speaking.
    expect(screen.queryByText(words.mine.joinedFree)).toBeNull()
    expect(screen.queryByText(words.mine.joined)).toBeNull()
  })
})
