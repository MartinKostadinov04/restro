// @vitest-environment jsdom
// What a guest reads once all the money taken from their card was refunded (#1388), in both
// languages: the shared bill, a payment by one card, a song, a greeting and a booking's prepayment.
// The words are fixed letter for letter, so they are written out here.
import type { BookingView, GuestLinkBinding, SongsBinding, SongsState } from '@restro/shell'
import { shareHold, shareView } from '@restro/shell/testing'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketBooking } from './booking'
import {
  drawFace,
  fakeHost,
  orderingView,
  payingOf,
  paymentOf,
  resetPage,
  tableBillOf,
} from './services/test-kit'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

const LANGUAGES = [
  {
    locale: 'en_US',
    paid: 'Paid',
    card: 'Your card was refunded in full. If there is still something to pay, the staff will tell you.',
    song: 'Played · refunded in full',
    greeting: 'Read out · refunded in full',
    prepayment: 'The prepayment of €50.00 was refunded in full. Call the club if you need to.',
  },
  {
    locale: 'bg_BG',
    paid: 'Платено',
    card: 'Цялата сума е върната на картата ви. Ако остава нещо за плащане, персоналът ще ви каже.',
    song: 'Пусната · сумата е върната изцяло',
    greeting: 'Прочетен · сумата е върната изцяло',
    prepayment: 'Предплащането от 50,00 € е върнато изцяло. Обадете се на клуба, ако е нужно.',
  },
] as const

/** What the server adds once the refunds cover everything that was taken. */
const REFUNDED = { refundedInFull: true } as const

const plain = (text: string | null | undefined) => (text ?? '').replaceAll('\u00a0', ' ')

const SONGS: SongsState = {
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

const PLAYED: SongsState['mine'][number] = {
  id: 'sq_0123456789abcdefABCDEF' as SongsState['mine'][number]['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  ownFree: false,
  status: 'played',
  place: null,
  attachedToId: null,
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
}

const songsOf = (mine: SongsState['mine'][number]): SongsBinding => ({
  stage: 'ready',
  state: { ...SONGS, mine: [mine] },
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
  payment: null,
})

describe.each(LANGUAGES)('a card refunded in full, in $locale (#1388)', (words) => {
  const { locale } = words
  const view = { ...richView(), locale }

  /** The open pay sheet: its state panel, and the words of all of it. */
  function sheetOf(over: Parameters<typeof fakeHost>[0]) {
    drawFace(
      fakeHost({ tableBill: tableBillOf(), paying: payingOf(), ...over }),
      orderingView(locale),
    )
    fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
    return screen.getByRole('dialog')
  }

  /** The sentence stands alone: no "Paid", no payment number, no receipt to wait for. */
  function saysOnlyTheRefund(sheet: HTMLElement, number: string) {
    expect(plain(sheet.textContent)).toContain(words.card)
    expect(sheet.textContent).not.toContain(number)
    expect(sheet.textContent).not.toContain(words.paid)
    expect(sheet.querySelector('[data-slot$="receipt.line"]')).toBeNull()
  }

  it.each(['captured', 'unconfirmed'] as const)('a payment by one card that is %s', (state) => {
    const paid = paymentOf({ state, taken: true, form: null, ...REFUNDED })
    saysOnlyTheRefund(sheetOf({ payment: paid }), paid.number)
  })

  it('this phone’s card on a shared bill', () => {
    const share = shareView({
      state: 'captured',
      mine: { ...shareHold({ state: 'captured', form: null }), ...REFUNDED },
    })
    saysOnlyTheRefund(sheetOf({ share }), share.number)
  })

  it('a song that was played, in its one status line', () => {
    render(<EditorialMarketSongs view={view} songs={songsOf({ ...PLAYED, ...REFUNDED })} />)
    const row = screen.getByTestId('song-request')
    expect(within(row).getByRole('status').textContent).toBe(words.song)
  })

  it('a greeting that was read out', () => {
    const greeting = { ...PLAYED, kind: 'greeting', title: null, artist: null } as const
    render(<EditorialMarketSongs view={view} songs={songsOf({ ...greeting, ...REFUNDED })} />)
    expect(screen.getByTestId('greeting-line').textContent).toBe(words.greeting)
  })

  const BOOKING: BookingView = {
    locale,
    venueName: 'Club Night',
    on: true,
    nights: [{ date: '2026-11-28', label: 'Sat, 28 Nov', open: true }],
    guestMay: 'night',
    areas: [],
    plans: [],
    prepayment: {
      amount: locale === 'en_US' ? '€50.00' : '50,00 €',
      wording: null,
      refundWording: null,
      receiptEmail: false,
    },
  }
  const prepaymentLines = (root: HTMLElement) =>
    [...root.querySelectorAll('[data-part="booking.prepayment"]')].map((line) =>
      plain(line.textContent),
    )

  it('a booking’s prepayment, on the page after paying', () => {
    const { container } = render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={{
          stage: 'confirmed',
          refusal: null,
          night: null,
          checkNight: vi.fn(),
          send: vi.fn(),
          prepayment: 'taken',
          ...{ prepaymentRefunded: true },
        }}
      />,
    )
    expect(prepaymentLines(container)).toEqual([words.prepayment])
  })

  it('a booking’s prepayment, on the guest’s own link', () => {
    const link: GuestLinkBinding = {
      stage: 'shown',
      booking: {
        night: '2026-11-28',
        time: '22:30',
        partySize: 4,
        spots: [],
        state: 'confirmed',
        canCancel: true,
        nightStarted: false,
        prepayment: null,
        ...{ prepaymentRefunded: { amountMinor: 5_000, currency: 'EUR' } },
      },
      cancelling: false,
      refusal: null,
      cancel: vi.fn(),
      retry: vi.fn(),
    }
    const { container } = render(
      <EditorialMarketBooking view={view} booking={BOOKING} guestLink={link} />,
    )
    expect(prepaymentLines(container)).toEqual([words.prepayment])
  })
})
