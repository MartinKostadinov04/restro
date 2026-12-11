// @vitest-environment jsdom
// The pay button's own label is the figure a guest meets before the card (#735): it must be the
// amount held, once. A song at 5.00 with a 2.00 greeting holds 7.00; a greeting on its own at 2.00
// holds 2.00. The prices differ from each other, so a double count cannot pass by coincidence.
import { type SongsBinding, type SongsState, songAmountText } from '@restro/shell'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

type Mine = SongsState['mine'][number]
const ID = 'sq_0123456789abcdefABCDEF' as Mine['id']

const stateWith = (mine: Mine): SongsState => ({
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 200, freeGreetingMinor: 200, currency: 'EUR' },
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
  mine: [mine],
})

const row = (over: Partial<Mine>): Mine => ({
  id: ID,
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  // Their own ask, which the request's kind is not once another guest has paid for the same song
  // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
  ownFree: over.isFree ?? false,
  status: 'waiting',
  place: null,
  greeting: 'waiting',
  greetingResent: false,
  ahead: null,
  moneyState: 'awaiting_guest',
  reason: null,
  amountMinor: 700,
  currency: 'EUR',
  canWithdraw: true,
  withdrawn: false,
  moneyWasHeld: true,
  report: null,
  canReport: false,
  ...over,
})

function labelOf(mine: Mine): string {
  const mount = vi.fn((_element: object, _props: { readonly label: string }) => ({
    update: vi.fn(),
    unmount: vi.fn(),
  }))
  const songs: SongsBinding = {
    stage: 'ready',
    state: stateWith(mine),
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
    payForm: { mount },
    payment: {
      requestId: ID,
      reply: {
        state: 'form',
        reason: null,
        form: { provider: 'sim', values: { a: 'b' }, endsAt: '2026-11-26T22:30:00+02:00' },
      },
    },
  }
  render(<EditorialMarketSongs view={{ ...richView(), locale: 'en_US' }} songs={songs} />)
  expect(mount).toHaveBeenCalledOnce()
  return mount.mock.calls[0]?.[1].label ?? ''
}

describe('the pay button’s label', () => {
  it('is the whole hold for a song with a greeting: 7.00, not 9.00', () => {
    const label = labelOf(row({ amountMinor: 700 }))
    expect(label).toContain(songAmountText(700, 'EUR', 'en_US'))
    expect(label).not.toContain(songAmountText(900, 'EUR', 'en_US'))
  })

  it('is the greeting’s price once for a greeting on its own: 2.00, not 4.00', () => {
    const label = labelOf(row({ kind: 'greeting', title: null, artist: null, amountMinor: 200 }))
    expect(label).toContain(songAmountText(200, 'EUR', 'en_US'))
    expect(label).not.toContain(songAmountText(400, 'EUR', 'en_US'))
  })
})
