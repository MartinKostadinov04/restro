// @vitest-environment jsdom
// The two parts every staff panel draws (#1290): the "card payments are stopped" flag, and the
// "Card payment needs a look" mark with the line its opening shows. The words are the approved ones,
// compared as whole strings, in both languages.
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { LookView } from '@/server/paying-flag'
import { renderWithIntl } from '@/test-utils'

import { PayingFlag } from './paying-flag'
import { LookMark, PaymentLooks } from './payment-look'

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

const flag = (state: Parameters<typeof PayingFlag>[0]['state'], canReconnect: boolean) =>
  renderWithIntl(
    <PayingFlag
      venueId={VENUE}
      source="Till"
      provider="Stripe"
      state={state}
      canReconnect={canReconnect}
    />,
  )

describe('the flag', () => {
  it.each(['lost', 'restricted', 'closed'] as const)(
    'offers Reconnect while %s, to a person who may connect payments',
    (state) => {
      flag(state, true)
      expect(screen.getByTestId('pause-banner').getAttribute('data-state')).toBe(state)
      const link = screen.getByRole('link', { name: 'Reconnect' })
      expect(link.getAttribute('href')).toContain(VENUE)
      expect(link.getAttribute('href')).toContain('paying')
    },
  )

  it('says who reconnects to everyone else, and gives them no link', () => {
    flag('lost', false)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByRole('status').textContent).toContain(
      'Someone allowed to connect payments reconnects it in Settings, Paying.',
    )
  })

  it.each(['paused', 'refused', 'restro_key'] as const)(
    'offers nothing to press while %s: connecting again would not help',
    (state) => {
      flag(state, true)
      expect(screen.getByRole('status').getAttribute('data-state')).toBe(state)
      expect(screen.queryByRole('link')).toBeNull()
    },
  )

  it('has no way to dismiss it', () => {
    flag('paused', true)
    expect(screen.queryByRole('button')).toBeNull()
  })
})

const lines = (
  looks: readonly LookView[],
  locale: 'en' | 'bg' = 'en',
  source: string | null = 'Till',
) => {
  const drawn = renderWithIntl(<PaymentLooks looks={looks} source={source} />, { locale })
  const marks = screen.queryAllByTestId('payment-look').map((one) => one.textContent)
  const said = screen.queryAllByTestId('payment-look-line').map((one) => one.textContent)
  drawn.unmount()
  return { marks, said }
}

describe('the mark and its line', () => {
  it('says a payment that is open can’t finish', () => {
    expect(lines([{ look: 'open', provider: 'Stripe' }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [
        "This card payment can't finish right now and is being checked. Don't take the money another way yet.",
      ],
    })
    expect(lines([{ look: 'open', provider: 'Stripe' }], 'bg')).toEqual({
      marks: ['Плащането с карта иска проверка'],
      said: [
        'Това плащане с карта не може да приключи в момента и се проверява. Засега не приемайте парите по друг начин.',
      ],
    })
  })

  it('names the provider where nobody knows if the card was charged', () => {
    expect(lines([{ look: 'unknown', provider: 'Stripe' }]).said).toEqual([
      "It isn't known if the card was charged. Check it in the Stripe account used then, before anyone takes the money again.",
    ])
    expect(lines([{ look: 'unknown', provider: 'Stripe' }], 'bg').said).toEqual([
      'Не е ясно дали картата е таксувана. Проверете в сметката в Stripe, използвана тогава, преди някой да приеме парите отново.',
    ])
    // With no name for the provider the approved line does not fit: the label stands alone.
    expect(lines([{ look: 'unknown', provider: null }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [],
    })
  })

  it('sends a payment that ended not charged, its items still set aside, to the POS', () => {
    expect(lines([{ look: 'locked', provider: 'Stripe' }]).said).toEqual([
      "The card was not charged, but the items are still set aside for this payment. Check in Till that they are back on the guests' bill, then take the payment there.",
    ])
    expect(lines([{ look: 'locked', provider: 'Stripe' }], 'bg', 'Касата').said).toEqual([
      'Картата не е таксувана, но артикулите още са отделени за това плащане. Проверете в Касата дали са обратно в сметката на гостите и приемете плащането там.',
    ])
  })

  it('shows the label alone where items are still set aside though a card was charged', () => {
    expect(lines([{ look: 'locked_charged', provider: 'Stripe' }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [],
    })
  })

  it('shows the label alone once the provider answered for a payment not known', () => {
    expect(lines([{ look: 'unknown_answered', provider: 'Stripe' }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [],
    })
  })

  it('shows the label alone for an order paid first that may be at the POS', () => {
    expect(lines([{ look: 'locked_order', provider: 'Stripe' }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [],
    })
  })

  it('is one mark for several payments, each true line once', () => {
    const { marks, said } = lines([
      { look: 'open', provider: 'Stripe' },
      { look: 'open', provider: 'Stripe' },
      { look: 'locked', provider: 'Stripe' },
    ])
    expect(marks).toHaveLength(1)
    expect(said).toHaveLength(2)
  })

  it('draws nothing where nothing needs a look', () => {
    expect(lines([])).toEqual({ marks: [], said: [] })
  })

  it('has a label of its own on a waiting refund', () => {
    renderWithIntl(<LookMark of="refund" />)
    expect(screen.getByTestId('payment-look').textContent).toBe('Refund needs a look')
  })

  it('has it in Bulgarian too', () => {
    renderWithIntl(<LookMark of="refund" />, { locale: 'bg' })
    expect(screen.getByTestId('payment-look').textContent).toBe('Връщането иска проверка')
  })
})
