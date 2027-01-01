// @vitest-environment jsdom
// A price that changed before the send arrived (D222 point 6): the question stands where the send
// button was, names both amounts, and is answered with the step's own button at the new price or
// with Back. The same on all four sends of the screen: a song, a greeting from either panel, a join.
import {
  type SongPriceChange,
  type SongQueueView,
  type SongsBinding,
  type SongsState,
  songAmountText,
  stringsFor,
} from '@restro/shell'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

const WAITING = 'sq_0123456789abcdefABCDEG'
const OTHER = 'sq_0123456789abcdefABCDEH'

const PRICED: SongsState = {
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
const PICKED: NonNullable<SongsBinding['picked']> = {
  providerRef: 'yt_a',
  title: 'Song A',
  artist: 'Artist A',
}
const row = (id: string, title: string, place: number | null) => ({
  id,
  title,
  artist: 'Artist',
  supporters: 1,
  place,
  name: null,
  mine: false,
})
const QUEUE: SongQueueView = {
  withDj: [],
  waiting: [row(WAITING, 'Song W', 1), row(OTHER, 'Song O', 2)],
  waitingTotal: 2,
}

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
    picked: null,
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
    payForm: { mount: vi.fn(() => ({ update: vi.fn(), unmount: vi.fn() })) },
    payment: null,
    ...over,
  }
}

const changeOf = (
  send: SongPriceChange['send'],
  oldMinor: number,
  newMinor: number,
  songRequestId: string | null = null,
): SongPriceChange => ({ send, oldMinor, newMinor, currency: 'EUR', songRequestId })

const LANGUAGES = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
] as const

describe.each(LANGUAGES)('a changed price on the song screen, in %s', (_name, locale) => {
  const words = stringsFor(locale).songs
  const view = { ...richView(), locale }
  const money = (minor: number) => songAmountText(minor, 'EUR', locale)
  const screenOf = (songs: SongsBinding) => <EditorialMarketSongs view={view} songs={songs} />
  const draw = (over: Partial<SongsBinding>) => {
    const songs = bind(over)
    const { rerender } = render(screenOf(songs))
    return {
      songs,
      again: (next: Partial<SongsBinding>) => rerender(screenOf({ ...songs, ...next })),
    }
  }
  const question = () => screen.getByRole('alertdialog', { name: words.priceChanged.title })
  const button = (name: string) => within(question()).getByRole('button', { name })

  it.each([
    ['up', 500, 700],
    ['down', 500, 300],
  ])('asks a song again when its price went %s, and sends at the new one', (_way, was, now) => {
    const { songs } = draw({ picked: PICKED, priceChange: changeOf('ask', was, now) })
    expect(question().textContent).toContain(words.priceChanged.line(money(was), money(now)))
    expect(question().querySelector('.rm-sr')?.textContent).toBe(
      words.priceChanged.read(money(was), money(now)),
    )
    // The question stands in the button's place: there is no second send on the step.
    expect(screen.getAllByRole('button', { name: words.decide.send(money(now)) })).toHaveLength(1)
    fireEvent.click(button(words.decide.send(money(now))))
    expect(songs.ask).toHaveBeenCalledExactlyOnceWith({ seenMinor: now })
  })

  it('asks between free and paid, both ways, with the word for free', () => {
    const paid = draw({
      picked: PICKED,
      state: { ...PRICED, price: null },
      priceChange: changeOf('ask', 0, 500),
    })
    expect(question().textContent).toContain(
      words.priceChanged.line(words.decide.kindFree, money(500)),
    )
    fireEvent.click(button(words.decide.send(money(500))))
    expect(paid.songs.ask).toHaveBeenCalledExactlyOnceWith({ seenMinor: 500 })
    cleanup()
    const free = draw({ picked: PICKED, priceChange: changeOf('ask', 500, 0) })
    expect(question().textContent).toContain(
      words.priceChanged.line(money(500), words.decide.kindFree),
    )
    fireEvent.click(button(words.decide.sendFree))
    expect(free.songs.ask).toHaveBeenCalledExactlyOnceWith({ seenMinor: 0 })
  })

  it('asks a greeting on its own again, with the words still in the field', () => {
    const { songs } = draw({
      greetingWords: 'Happy birthday',
      priceChange: changeOf('greeting', 400, 600),
    })
    const field = screen.getByLabelText(words.greetingOnly.label) as HTMLTextAreaElement
    expect(field.value).toBe('Happy birthday')
    fireEvent.click(button(words.greetingOnly.send(money(600))))
    expect(songs.orderGreeting).toHaveBeenCalledExactlyOnceWith(null, 600)
  })

  it('asks a greeting again that became free, or has a price now', () => {
    const free = draw({ greetingWords: 'Hi', priceChange: changeOf('greeting', 400, 0) })
    fireEvent.click(button(words.greetingOnly.sendFree))
    expect(free.songs.orderGreeting).toHaveBeenCalledExactlyOnceWith(null, 0)
    cleanup()
    const paid = draw({
      greetingWords: 'Hi',
      state: { ...PRICED, price: null, freeGreetings: true },
      priceChange: changeOf('greeting', 0, 400),
    })
    fireEvent.click(button(words.greetingOnly.send(money(400))))
    expect(paid.songs.orderGreeting).toHaveBeenCalledExactlyOnceWith(null, 400)
  })

  it('asks the greeting offered on a song the DJ already has', () => {
    const { songs } = draw({
      picked: PICKED,
      withDj: 'yt_a',
      withDjRequest: null,
      greetingWords: 'Hi',
      priceChange: changeOf('greeting', 400, 600),
    })
    fireEvent.click(button(words.greetingOnly.send(money(600))))
    expect(songs.orderGreeting).toHaveBeenCalledExactlyOnceWith(null, 600)
  })

  it('asks a join again on its own row only', () => {
    const { songs } = draw({ queue: QUEUE, priceChange: changeOf('support', 500, 700, WAITING) })
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    const [first, second] = screen.getAllByTestId('queue-item')
    expect(first?.contains(question())).toBe(true)
    expect(second?.textContent).toContain(words.queue.supportPaid(money(500)))
    const confirm = button(words.queue.supportSongPaid('Song W', 'Artist', money(700)))
    expect(confirm.textContent).toBe(words.queue.supportPaid(money(700)))
    fireEvent.click(confirm)
    expect(songs.support).toHaveBeenCalledExactlyOnceWith(WAITING, 700)
  })

  it('asks a join again that is free now', () => {
    const { songs } = draw({ queue: QUEUE, priceChange: changeOf('support', 500, 0, WAITING) })
    const confirm = button(words.queue.supportSongFree('Song W', 'Artist'))
    expect(confirm.textContent).toBe(words.queue.supportFree)
    fireEvent.click(confirm)
    expect(songs.support).toHaveBeenCalledExactlyOnceWith(WAITING, 0)
  })

  it('takes the focus, gives it back to the send button, and closes with Back or Escape', () => {
    const { songs, again } = draw({ picked: PICKED })
    again({ priceChange: changeOf('ask', 500, 700) })
    expect(document.activeElement).toBe(question())
    fireEvent.click(button(words.priceChanged.back))
    fireEvent.keyDown(question(), { key: 'Escape' })
    expect(songs.stepBack).toHaveBeenCalledTimes(2)
    expect(songs.ask).not.toHaveBeenCalled()
    again({ priceChange: null })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: words.decide.send(money(500)) }),
    )
  })

  it('is read again when the price changed once more', () => {
    const { again } = draw({ picked: PICKED, priceChange: changeOf('ask', 500, 700) })
    button(words.priceChanged.back).focus()
    again({ priceChange: changeOf('ask', 700, 800) })
    expect(document.activeElement).toBe(question())
    expect(question().textContent).toContain(words.priceChanged.line(money(700), money(800)))
  })

  it('stays while its confirmation is on the way, and cannot be left then', () => {
    const { songs } = draw({
      picked: PICKED,
      asking: true,
      priceChange: changeOf('ask', 500, 700),
    })
    const confirm = button(words.decide.sending) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect((button(words.priceChanged.back) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(question(), { key: 'Escape' })
    expect(songs.stepBack).not.toHaveBeenCalled()
  })

  it('is over when the guest chooses the other kind of request', () => {
    const { songs } = draw({
      picked: PICKED,
      state: { ...PRICED, freeRequests: true },
      priceChange: changeOf('ask', 500, 700),
    })
    fireEvent.click(screen.getByRole('radio', { name: words.decide.kindFree }))
    expect(songs.stepBack).toHaveBeenCalledOnce()
  })

  it('still holds a paid send while the address is not one', () => {
    const { songs } = draw({
      picked: PICKED,
      email: 'not an address',
      priceChange: changeOf('ask', 500, 700),
    })
    fireEvent.click(button(words.decide.send(money(700))))
    expect(songs.ask).not.toHaveBeenCalled()
    expect(screen.getByText(words.decide.emailInvalid)).toBeTruthy()
  })
})
