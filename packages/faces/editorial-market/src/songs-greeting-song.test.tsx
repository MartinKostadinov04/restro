// @vitest-environment jsdom
// The optional song a greeting is read with (D203): a dropdown of the guest's own songs that are
// still waiting or with the DJ, hidden where they have none. What is proved:
//   - no such song, no dropdown, no hint and no lonely "No song";
//   - the list is a filter of `mine`: songs only, waiting or with the DJ, never a played, ended or
//     greeting row, and a song on its card step is left out;
//   - the choice goes to the order, and "No song" sends `null`;
//   - the hint under it promises nothing about order;
//   - a greeting row names the song it was asked to be read with;
//   - the with-DJ offer opens the flow with that song already chosen, and a paid greeting's address
//     hint is the greeting's own.
import { type Locale, type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
const WAITING = 'sq_aaaaaaaaaaaaaaaaaaaaaa' as Mine['id']
const WITH_DJ = 'sq_bbbbbbbbbbbbbbbbbbbbbb' as Mine['id']
const PLAYED = 'sq_cccccccccccccccccccccc' as Mine['id']
const ENDED = 'sq_dddddddddddddddddddddd' as Mine['id']
const GREETING = 'sq_eeeeeeeeeeeeeeeeeeeeee' as Mine['id']
const CARD = 'sq_ffffffffffffffffffffff' as Mine['id']

const row = (over: Partial<Mine> = {}): Mine => ({
  id: WAITING,
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  ownFree: false,
  status: 'waiting',
  place: 3,
  attachedToId: null,
  ahead: null,
  moneyState: 'held',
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
  greetingWords: 'Happy birthday Ana',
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
  ...over,
})

const withMine = (mine: readonly Mine[]): SongsState => ({ ...STATE, mine: [...mine] })

function draw(locale: Locale, over: Partial<SongsBinding> = {}) {
  const songs = binding(over)
  render(<EditorialMarketSongs view={{ ...richView(), locale }} songs={songs} />)
  return songs
}

const SONGS = [
  row({ id: WAITING, title: 'Song A', artist: 'Artist A' }),
  row({ id: WITH_DJ, title: 'Song B', artist: 'Artist B', status: 'with_dj', place: null }),
]

describe.each(LANGUAGES)('the song a greeting is read with, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('is not drawn when the guest has no song that can take a greeting', () => {
    draw(locale, { state: withMine([]) })
    expect(screen.queryByLabelText(words.greetingOnly.songLabel)).toBeNull()
    expect(screen.queryByText(words.greetingOnly.songNone)).toBeNull()
    expect(screen.queryByText(words.greetingOnly.songHint)).toBeNull()
  })

  it('lists only their songs that are waiting or with the DJ', () => {
    draw(locale, {
      state: withMine([
        ...SONGS,
        row({ id: PLAYED, title: 'Song C', status: 'played', moneyState: 'captured' }),
        row({ id: ENDED, title: 'Song D', status: 'not_played', moneyState: 'released' }),
        row({ id: CARD, title: 'Song E', moneyState: 'awaiting_guest' }),
        row({ id: GREETING, kind: 'greeting', title: null, artist: null, place: null }),
      ]),
    })
    const select = screen.getByLabelText(words.greetingOnly.songLabel) as HTMLSelectElement
    expect([...select.options].map((option) => option.textContent)).toEqual([
      words.greetingOnly.songNone,
      words.greetingOnly.songOption('Song A', 'Artist A'),
      words.greetingOnly.songOption('Song B', 'Artist B'),
    ])
    expect(select.value).toBe('')
  })

  it('sends the song they picked, and null for no song', () => {
    const songs = draw(locale, { state: withMine(SONGS) })
    const select = screen.getByLabelText(words.greetingOnly.songLabel)
    const send = screen.getByRole('button', { name: /4/ })
    fireEvent.click(send)
    expect(songs.orderGreeting).toHaveBeenLastCalledWith(null, 400)
    fireEvent.change(select, { target: { value: WITH_DJ } })
    fireEvent.click(send)
    expect(songs.orderGreeting).toHaveBeenLastCalledWith(WITH_DJ, 400)
    fireEvent.change(select, { target: { value: '' } })
    fireEvent.click(send)
    expect(songs.orderGreeting).toHaveBeenLastCalledWith(null, 400)
  })

  it('promises nothing about the order, and sits under the dropdown', () => {
    draw(locale, { state: withMine(SONGS) })
    const select = screen.getByLabelText(words.greetingOnly.songLabel)
    const hint = document.getElementById(select.getAttribute('aria-describedby') ?? '')
    expect(hint?.textContent).toBe(words.greetingOnly.songHint)
    expect(hint?.previousElementSibling).toBe(select)
    expect(words.greetingOnly.songHint).not.toMatch(
      /before|during|after|next|преди|по време|след|следва/i,
    )
  })

  it('falls back to no song when the chosen one has stopped being offered', () => {
    const songs = binding({ state: withMine(SONGS) })
    const view = { ...richView(), locale }
    const { rerender } = render(<EditorialMarketSongs view={view} songs={songs} />)
    fireEvent.change(screen.getByLabelText(words.greetingOnly.songLabel), {
      target: { value: WITH_DJ },
    })
    // It played while they typed: the next read no longer offers it.
    const next = binding({
      ...songs,
      state: withMine([
        SONGS[0] as Mine,
        row({ id: WITH_DJ, title: 'Song B', artist: 'Artist B', status: 'played' }),
      ]),
    })
    rerender(<EditorialMarketSongs view={view} songs={next} />)
    expect((screen.getByLabelText(words.greetingOnly.songLabel) as HTMLSelectElement).value).toBe(
      '',
    )
  })

  it('keeps their words on the screen when the order is refused for the song', () => {
    draw(locale, { state: withMine(SONGS), refusal: 'attachment_settled' })
    expect(screen.getByRole('alert').textContent).toBe(words.refusal.attachment_settled)
    expect((screen.getByLabelText(words.greetingOnly.label) as HTMLTextAreaElement).value).toBe(
      'Happy birthday Ana',
    )
  })

  it('names the song on the greeting row that was asked to be read with it', () => {
    draw(locale, {
      state: withMine([
        ...SONGS,
        row({
          id: GREETING,
          kind: 'greeting',
          title: null,
          artist: null,
          place: null,
          attachedToId: WITH_DJ,
          amountMinor: 400,
        }),
      ]),
    })
    expect(screen.getByTestId('greeting-song').textContent).toBe(words.mine.greetingSong('Song B'))
  })

  it('opens the with-DJ offer with the song already chosen, and sends it', () => {
    const songs = draw(locale, {
      state: withMine(SONGS),
      picked: { providerRef: 'yt_b', title: 'Song B', artist: 'Artist B' },
      withDj: 'yt_b',
      withDjRequest: WITH_DJ,
    })
    const select = screen.getByLabelText(words.greetingOnly.songLabel) as HTMLSelectElement
    expect(select.value).toBe(WITH_DJ)
    fireEvent.click(screen.getByTestId('with-dj-send'))
    expect(songs.orderGreeting).toHaveBeenCalledWith(WITH_DJ, 400)
    // They may still choose no song: the tap's song is then not put on the order.
    fireEvent.change(select, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('with-dj-send'))
    expect(songs.orderGreeting).toHaveBeenLastCalledWith(null, 400)
  })

  it('gives a paid greeting its own address hint, and a free one no address field', () => {
    draw(locale, { state: withMine(SONGS) })
    expect(screen.getByText(words.greetingOnly.emailHint)).toBeTruthy()
    cleanup()
    draw(locale, {
      state: { ...withMine(SONGS), price: null, freeGreetings: true },
    })
    expect(screen.queryByText(words.greetingOnly.emailHint)).toBeNull()
  })
})
