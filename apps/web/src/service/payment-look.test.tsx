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
  })

  it('says where to check it when the provider has no name', () => {
    expect(lines([{ look: 'unknown', provider: null }]).said).toEqual([
      "It isn't known if the card was charged. Check it in the payment account used then, before anyone takes the money again.",
    ])
    expect(lines([{ look: 'unknown', provider: null }], 'bg').said).toEqual([
      'Не е ясно дали картата е таксувана. Проверете в платежната сметка, използвана тогава, преди някой да приеме парите отново.',
    ])
  })

  it('sends a payment that ended not charged, its items still set aside, to the POS', () => {
    expect(lines([{ look: 'locked', provider: 'Stripe' }]).said).toEqual([
      "The card was not charged, but the items are still set aside for this payment. Check in Till that they are back on the guests' bill, then take the payment there.",
    ])
    expect(lines([{ look: 'locked', provider: 'Stripe' }], 'bg', 'Касата').said).toEqual([
      'Картата не е таксувана, но артикулите още са отделени за това плащане. Проверете в Касата дали са обратно в сметката на гостите и приемете плащането там.',
    ])
  })

  it('asks for both checks where items are still set aside though a card was charged', () => {
    expect(lines([{ look: 'locked_charged', provider: 'Stripe' }]).said).toEqual([
      'A card was charged, and the items are still set aside for this payment. Check at Stripe which cards were charged and in Till what is still to be paid, before anyone takes more money.',
    ])
    expect(lines([{ look: 'locked_charged', provider: 'Stripe' }], 'bg', 'Касата').said).toEqual([
      'Има таксувана карта, а артикулите още са отделени за това плащане. Проверете в Stripe кои карти са таксувани и в Касата какво остава за плащане, преди някой да приеме още пари.',
    ])
  })

  it.each([
    [
      'charged',
      "said later that the card was charged. Don't take the money again. If someone already did, one of the two payments needs to be refunded.",
      'че картата е таксувана. Не приемайте парите отново. Ако вече са приети, едното от двете плащания трябва да се върне.',
    ],
    [
      'not_charged',
      'said later that the card was not charged. If nobody has taken the money another way, the guest still has to pay.',
      'че картата не е таксувана. Ако парите не са приети по друг начин, гостът още трябва да плати.',
    ],
    [
      'all',
      "said later that all the cards were charged. Don't take the money again. If someone already did, one of the two payments needs to be refunded.",
      'че всички карти са таксувани. Не приемайте парите отново. Ако вече са приети, едното от двете плащания трябва да се върне.',
    ],
    [
      'none',
      'said later that none of the cards were charged. If nobody has taken the money another way, the guest still has to pay.',
      'че нито една карта не е таксувана. Ако парите не са приети по друг начин, гостът още трябва да плати.',
    ],
  ] as const)('says what the provider answered of a payment not known: %s', (answer, en, bg) => {
    const look = 'unknown_answered'
    expect(lines([{ look, provider: 'Stripe', answer }]).said).toEqual([`Stripe ${en}`])
    expect(lines([{ look, provider: null, answer }]).said).toEqual([`The payment provider ${en}`])
    expect(lines([{ look, provider: 'Stripe', answer }], 'bg').said).toEqual([
      `По-късно дойде отговор от Stripe, ${bg}`,
    ])
    expect(lines([{ look, provider: null, answer }], 'bg').said).toEqual([
      `По-късно дойде отговор от доставчика на плащания, ${bg}`,
    ])
  })

  it('says where to check which cards were charged, where only some were', () => {
    const look = { look: 'unknown_answered', answer: 'some' } as const
    expect(lines([{ ...look, provider: 'Stripe' }]).said).toEqual([
      'Stripe said later that only some of the cards were charged. Check at Stripe which ones. If nobody has taken the rest another way, it still has to be paid.',
    ])
    expect(lines([{ ...look, provider: null }]).said).toEqual([
      'The payment provider said later that only some of the cards were charged. Check at the payment provider which ones. If nobody has taken the rest another way, it still has to be paid.',
    ])
    expect(lines([{ ...look, provider: null }], 'bg').said).toEqual([
      'По-късно дойде отговор от доставчика на плащания, че само част от картите са таксувани. Проверете при доставчика на плащания кои са. Ако останалото не е прието по друг начин, още трябва да се плати.',
    ])
  })

  it('is the label alone for a song request the provider answered', () => {
    expect(lines([{ look: 'unknown_answered', provider: 'Stripe' }])).toEqual({
      marks: ['Card payment needs a look'],
      said: [],
    })
  })

  it('says where to check when a charged card has a provider with no name', () => {
    const look = { look: 'locked_charged', provider: null } as const
    expect(lines([look]).said[0]).toContain('Check at the payment provider which cards')
    expect(lines([look], 'bg').said[0]).toContain('Проверете при доставчика на плащания кои карти')
  })

  it('sends an order paid first, its card not charged, to the POS', () => {
    expect(lines([{ look: 'locked_order', provider: 'Stripe' }]).said).toEqual([
      'The card was not charged. Check in Till if the order is there. If it is, take the payment there. If not, ask the guest to order again.',
    ])
    expect(lines([{ look: 'locked_order', provider: 'Stripe' }], 'bg', 'Касата').said).toEqual([
      'Картата не е таксувана. Проверете в Касата дали поръчката е там. Ако е там, приемете плащането там. Ако не е, помолете госта да поръча отново.',
    ])
  })

  it('warns of taking the money again for an order paid first whose card was charged', () => {
    expect(lines([{ look: 'locked_order_charged', provider: 'Stripe' }]).said).toEqual([
      'The card was charged. Check in Till if the order is there, before anyone takes money for it or the guest orders again.',
    ])
    expect(
      lines([{ look: 'locked_order_charged', provider: 'Stripe' }], 'bg', 'Касата').said,
    ).toEqual([
      'Картата е таксувана. Проверете в Касата дали поръчката е там, преди някой да приеме пари за нея или гостът да поръча отново.',
    ])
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
