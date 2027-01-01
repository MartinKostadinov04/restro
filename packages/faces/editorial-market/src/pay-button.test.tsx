// @vitest-environment jsdom
// The card form's button looks like a button on every page that draws the form (#1238). The form is
// the host's and the button inside it carries a class the face names, so a class the page's own
// stylesheet has no rule for leaves a line of plain text under the provider's fields: the guest has
// filled in a card and sees nothing to press. The menu page's stylesheet is not on these two pages.
import {
  type BookingBinding,
  type BookingView,
  type PayFormSlot,
  type SongsBinding,
  type SongsState,
  stringsFor,
} from '@restro/shell'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketBooking } from './booking'
import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

afterEach(cleanup)

/** A host that draws the form's button as the real card forms do: with the class it was handed. */
const payForm: PayFormSlot = {
  mount(target, props) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = props.buttonClass
    button.textContent = props.label
    button.dataset.slot = 'pay.form.submit'
    ;(target as HTMLElement).replaceChildren(button)
    return { update: () => {}, unmount: () => (target as HTMLElement).replaceChildren() }
  },
}

/** What the page's own stylesheets say about the pay button, the last rule for a property winning. */
function styleOfPayButton(): Record<string, string> {
  const button = document.querySelector('[data-slot="pay.form.submit"]')
  if (button === null) throw new Error('the page drew no card form')
  const said: Record<string, string> = {}
  for (const sheet of document.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (!('selectorText' in rule) || !button.matches(String(rule.selectorText))) continue
      const { style } = rule as CSSStyleRule
      for (const property of style) said[property] = style.getPropertyValue(property)
    }
  }
  return said
}

function expectAButton() {
  const style = styleOfPayButton()
  expect(style.background ?? style['background-color']).toBe('var(--rm-button)')
  expect(style.color).toBe('var(--rm-on-button)')
  expect(Number.parseInt(style['min-height'] ?? '0', 10)).toBeGreaterThanOrEqual(44)
  expect(style.width).toBe('100%')
}

const SONG = 'sq_0123456789abcdefABCDEF' as SongsState['mine'][number]['id']

const songs: SongsBinding = {
  stage: 'ready',
  state: {
    venueName: 'Songs Club',
    door: 'open',
    price: { requestMinor: 500, greetingMinor: 200, currency: 'EUR' },
    greetings: true,
    freeGreetings: false,
    freeRequests: false,
    livePaid: [],
    showNames: true,
    releaseMinutes: 90,
    timeZone: 'Europe/Sofia',
    canPay: true,
    mine: [
      {
        id: SONG,
        kind: 'song',
        title: 'Song A',
        artist: 'Artist A',
        isFree: false,
        ownFree: false,
        status: 'waiting',
        place: null,
        attachedToId: null,
        ahead: null,
        moneyState: 'awaiting_guest',
        reason: null,
        amountMinor: 500,
        currency: 'EUR',
        canWithdraw: true,
        withdrawn: false,
        moneyWasHeld: true,
        report: null,
        canReport: false,
      },
    ],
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
  payForm,
  payment: {
    requestId: SONG,
    reply: {
      state: 'form',
      reason: null,
      form: { provider: 'sim', values: { a: 'b' }, endsAt: '2026-11-26T22:30:00+02:00' },
    },
  },
}

const booking: BookingView = {
  locale: 'en_US',
  venueName: 'Club Night',
  on: true,
  nights: [{ date: '2026-11-26', label: 'Thu, 26 Nov', open: true }],
  guestMay: 'night',
  areas: [],
  plans: [],
  prepayment: { amount: '€20.00', wording: null, refundWording: null, receiptEmail: false },
}

const paying: BookingBinding = {
  stage: 'paying',
  refusal: null,
  night: null,
  checkNight: vi.fn(),
  send: vi.fn(),
  prepayment: 'form',
  payForm,
}

describe('the card form’s pay button', () => {
  it('is a button on the song page', () => {
    render(<EditorialMarketSongs view={{ ...richView(), locale: 'en_US' }} songs={songs} />)
    expectAButton()
  })

  it('is a button on the booking page, clear of the form above it', () => {
    render(<EditorialMarketBooking view={richView()} booking={booking} binding={paying} />)
    expect(document.querySelector('[data-slot="pay.form.submit"]')?.textContent).toBe(
      stringsFor('en_US').booking.prepayment.hold('€20.00'),
    )
    expectAButton()
    expect(styleOfPayButton()['margin-top']).toBe('16px')
  })
})
