// @vitest-environment jsdom
// The guest's screen for a song the DJ already has (#1025, D200). What is held here, in both
// languages:
//
//   - before the tap nothing changes: the ordinary decide step, with its price line and its send;
//   - after it, the line that says the song is already with the DJ, in a live region with the
//     focus on it, and none of the waiting step left — no price line, no kind choice, no same-song
//     line, no send for the request;
//   - the offer's send is `orderGreeting` and never the ask, which refuses a session that already
//     holds a request for that song (#1062's first merge gate), and the optional address rides with
//     it where the greeting is sold and nowhere else;
//   - the greeting offered in the song's place: priced where the venue prices greetings, free where
//     it gives them away and has set no price, and absent where it takes none;
//   - **the gate reads the venue's two switches and never the song's money**: a venue that gives
//     greetings away and prices none still offers one, and a song in `livePaid` changes nothing
//     on this path;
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

/** A venue with a price that takes greetings at a price of their own (D203). */
const PRICED: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, freeGreetingMinor: 400, currency: 'EUR' },
  freeStandingGreetings: true,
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
 * The venue the gate was broken for: it takes greetings and **gives them away**, having set no
 * price for one. Deriving the offer from the song's money left this venue with the message and
 * nothing to buy.
 */
const GIVES_AWAY: SongsState = {
  ...PRICED,
  price: { ...PRICED.price, freeGreetingMinor: null } as SongsState['price'],
  freeStandaloneGreetings: true,
}

/** A venue that takes no greeting at all: the message stands alone. */
const NO_GREETING: SongsState = { ...PRICED, freeStandingGreetings: false }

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
    greetingWords: '',
    setGreetingWords: vi.fn(),
    orderGreeting: vi.fn(),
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

  it('offers the greeting at the venue’s greeting price, with the greeting’s hold rule', () => {
    const songs = draw(locale, { greetingWords: 'Happy birthday' })
    const priceText = songAmountText(400, 'EUR', locale)
    expect(screen.getByText(words.decide.withDjOffer)).toBeTruthy()
    const field = screen.getByLabelText(words.greetingOnly.label) as HTMLTextAreaElement
    // The words typed before the tap are in the offer's field, where the guest can see them.
    expect(field.value).toBe('Happy birthday')
    const hint = document.getElementById(field.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe(words.greetingOnly.hint(priceText))
    expect(holdRule()?.textContent).toBe(words.hold.ruleGreeting(90))
    const send = offerSend() as HTMLElement
    expect(send.textContent).toBe(words.greetingOnly.send(priceText))
    fireEvent.click(send)
    // **`orderGreeting`, and never the ask.** This guest's request for the song is already
    // written by the tap that offered this, and the ask refuses exactly that state, so a send
    // through it would be refused however the screen read (#1062's first merge gate, proved
    // against the real command in `packages/core/src/service/songs/with-dj-backing.test.ts`).
    expect(songs.orderGreeting).toHaveBeenCalledWith()
    expect(songs.ask).not.toHaveBeenCalled()
  })

  // **The ask's own address field, where the greeting is sold** (D189 point 1, resolved on #1062 by
  // the menu design area): the same label and the same hint, which is what "no new strings" means
  // here — the values are read from the wording owner's file, so a copy of its own would fail this.
  it('offers the ask’s own address field for the greeting’s payment, as the step’s last field', () => {
    const songs = draw(locale, { greetingWords: 'Happy birthday' })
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
    draw(locale, { state: GIVES_AWAY, greetingWords: 'Hello' })
    expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
    expect(screen.queryByLabelText(words.decide.emailLabel)).toBeNull()
    expect(screen.queryByText(words.decide.emailHint)).toBeNull()
  })

  // The ask's judgement too, at the same moment: an address that is not one holds the send and says
  // so in place, and the greeting is not lost to the provider's refusal of it (#915).
  it('holds the send on an address that is not one, and sends nothing', () => {
    const songs = draw(locale, { greetingWords: 'Happy birthday', email: 'mira@' })
    fireEvent.click(offerSend() as HTMLElement)
    expect(songs.orderGreeting).not.toHaveBeenCalled()
    const error = screen.getByText(words.decide.emailInvalid)
    expect(error.getAttribute('role')).toBe('alert')
    const field = screen.getByLabelText(words.decide.emailLabel) as HTMLInputElement
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(field)
    // And nothing about the address stops a guest who left none: it is never required.
    cleanup()
    const none = draw(locale, { greetingWords: 'Happy birthday' })
    fireEvent.click(offerSend() as HTMLElement)
    expect(none.orderGreeting).toHaveBeenCalledWith()
  })

  it('sends nothing while the field is empty', () => {
    draw(locale)
    expect((offerSend() as HTMLButtonElement).disabled).toBe(true)
  })

  it('offers the greeting where the venue gives greetings away and prices none', () => {
    draw(locale, { state: GIVES_AWAY, greetingWords: 'Hello' })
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
        greetingWords: 'Hello',
      })
      expect(note()?.textContent).toBe(words.decide.withDj)
      expect(screen.getByText(words.decide.withDjOffer)).toBeTruthy()
      expect(screen.getByLabelText(words.greetingOnly.label)).toBeTruthy()
    }
  })

  it('offers no greeting where the venue takes none: the line stands alone', () => {
    draw(locale, { state: NO_GREETING, greetingWords: 'Hello' })
    expect(note()?.textContent).toBe(words.decide.withDj)
    expect(screen.queryByText(words.decide.withDjOffer)).toBeNull()
    expect(screen.queryByLabelText(words.greetingOnly.label)).toBeNull()
    expect(holdRule()).toBeNull()
    expect(offerSend()).toBeNull()
  })
})

// ─── The guest's own row, once the greeting is bought ──────────────────────────────────────────

const ID = 'sq_0123456789abcdefABCDEF'
/** The song's own request, which the greeting is attached to. */
const SONG_ID = 'sq_9876543210fedcbaFEDCBA'
type Mine = SongsState['mine'][number]

/**
 * Their own row for the greeting ordered on a song the DJ already has: a greeting is its own order
 * (D203), so the row is the greeting's, it carries the greeting's money, and the song it asks to be
 * read with is the attachment — the song itself was asked for by somebody else and took nothing.
 */
const row = (over: Partial<Mine> = {}): Mine => ({
  id: ID as Mine['id'],
  kind: 'greeting',
  title: null,
  artist: null,
  isFree: false,
  ownFree: false,
  status: 'waiting',
  place: null,
  attachedToId: SONG_ID as Mine['attachedToId'],
  ahead: null,
  moneyState: 'awaiting_guest',
  moneyWasHeld: false,
  reason: null,
  amountMinor: 400,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  report: null,
  canReport: false,
  ...over,
})

/** A song request of their own at the venue's price, with its card step open. */
const songRow = (over: Partial<Mine> = {}): Mine =>
  row({
    kind: 'song',
    title: 'Song A',
    artist: 'Artist A',
    place: 3,
    attachedToId: null,
    amountMinor: 500,
    ...over,
  })

/**
 * The song they joined with the tap: the DJ already has it, so the join takes no money of its own
 * (D200) and the greeting's money is on the greeting's row beside it (D203).
 */
const backing = (over: Partial<Mine> = {}): Mine =>
  songRow({
    id: SONG_ID as Mine['id'],
    isFree: true,
    ownFree: true,
    status: 'with_dj',
    place: null,
    moneyState: null,
    amountMinor: 0,
    ...over,
  })

const mine = (
  over: Partial<SongsBinding> = {},
  requests: readonly Mine[] = [backing(), row()],
): SongsBinding =>
  bind({
    state: { ...PRICED, mine: [...requests] },
    picked: null,
    joined: SONG_ID,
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

/**
 * The hold rule on one of the rows, not the one in the greeting panel: this venue takes greetings,
 * so the panel for another one stands below the rows with its own copy of the same promise.
 */
const rowHoldRule = (index = 0): Element | null =>
  screen.getAllByTestId('song-request')[index]?.querySelector('[data-testid="hold-rule"]') ?? null

describe.each(LANGUAGES)('the guest’s own row on this path, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('pays for the greeting, holds it by the greeting’s rule, and names no price for the song', () => {
    render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={mine()} />)
    expect(screen.getByText(words.card.textGreeting)).toBeTruthy()
    expect(screen.queryByText(words.card.text)).toBeNull()
    expect(rowHoldRule(1)?.textContent).toBe(words.hold.ruleGreeting(90))
    // The note never names a price on this path, the card step included (D200).
    expect(screen.getByText(words.mine.joinedFree)).toBeTruthy()
    expect(screen.queryByText(words.mine.joined)).toBeNull()
  })

  it('keeps the song’s own words for a card step a song’s request opened', () => {
    render(
      <EditorialMarketSongs
        view={{ ...richView(), locale }}
        songs={mine({ joined: null, withDj: null }, [songRow()])}
      />,
    )
    expect(screen.getByText(words.card.text)).toBeTruthy()
    expect(screen.queryByText(words.card.textGreeting)).toBeNull()
    expect(rowHoldRule()?.textContent).toBe(words.hold.rule(90))
  })

  // A greeting has no with-DJ state of its own (D203): it waits for the DJ to read it out, so the
  // row says the greeting's own waiting line and holds by the greeting's own rule.
  it('holds the greeting by the greeting’s rule while the money stands', () => {
    render(
      <EditorialMarketSongs
        view={{ ...richView(), locale }}
        songs={mine({ payment: null }, [
          backing(),
          row({ moneyState: 'held', moneyWasHeld: true }),
        ])}
      />,
    )
    expect(screen.getByTestId('greeting-line').textContent).toBe(words.mine.greetingWaiting)
    expect(rowHoldRule(1)?.textContent).toBe(words.hold.ruleGreeting(90))
    // The song they joined takes nothing, whatever the greeting beside it holds, so its note never
    // names a price (D200) — and the greeting's money is never read onto it (D203).
    expect(screen.queryByText(words.mine.joined)).toBeNull()
  })
})
