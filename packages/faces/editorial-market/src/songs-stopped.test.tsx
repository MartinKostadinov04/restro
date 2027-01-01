// @vitest-environment jsdom
// What a song request reads when card payments stop before it was paid for (#1290, D214 numbers 7
// and 11), in both languages. The words are Martin's, written out here.
import { type SongsBinding, type SongsState, stringsFor } from '@restro/shell'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

type Mine = SongsState['mine'][number]
const REQUEST: Mine = {
  id: 'sq_0123456789abcdefABCDEF' as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  ownFree: false,
  status: 'waiting',
  place: 2,
  attachedToId: null,
  ahead: 1,
  moneyState: 'held',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  moneyWasHeld: true,
  report: null,
  canReport: false,
}

const binding = (one: Mine): SongsBinding => ({
  stage: 'ready',
  state: {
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
    canPay: false,
    mine: [one],
  },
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

const LANGUAGES = [
  {
    locale: 'en_US',
    paused: 'Card payments are paused right now. Nothing was charged.',
    pending: 'If your bank shows the amount as pending, it drops off within a few days.',
    checking: 'Your payment is being checked. Do not pay again. Ask the staff.',
  },
  {
    locale: 'bg_BG',
    paused: 'Плащането с карта в момента е спряно. Нищо не е таксувано.',
    pending: 'Ако банката ви показва сумата като чакаща, тя ще изчезне до няколко дни.',
    checking: 'Плащането ви се проверява. Не плащайте отново. Попитайте персонала.',
  },
] as const

describe.each(LANGUAGES)('a song request while card payments are stopped, in $locale', (words) => {
  function read(over: Partial<Mine>): string {
    const { container } = render(
      <EditorialMarketSongs
        view={{ ...richView(), locale: words.locale }}
        songs={binding({ ...REQUEST, ...over })}
      />,
    )
    return container.textContent ?? ''
  }

  it('with the stop recorded, nothing was charged; the pending line only where a hold was made', () => {
    const held = read({ stopped: 'uncharged_held' })
    expect(held).toContain(words.paused)
    expect(held).toContain(words.pending)
    cleanup()
    const never = read({ moneyState: 'awaiting_guest', moneyWasHeld: false, stopped: 'uncharged' })
    expect(never).toContain(words.paused)
    expect(never).not.toContain(words.pending)
  })

  it('without the record it is being checked, waiting, at its card form or played', () => {
    for (const over of [
      {},
      { status: 'played', place: null },
      { moneyState: 'awaiting_guest', moneyWasHeld: false },
    ] satisfies Partial<Mine>[]) {
      const text = read({ ...over, stopped: 'checking' })
      expect(text, JSON.stringify(over)).toContain(words.checking)
      expect(text, JSON.stringify(over)).not.toContain(words.paused)
      expect(text).not.toContain(stringsFor(words.locale).services.songMoney.playedNotTaken)
      cleanup()
    }
  })
})
